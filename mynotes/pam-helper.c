/*
 * Minimal, deliberately narrow PAM bridge for MyNotes.
 * It reads one password from stdin, authenticates the argv[1] Linux account,
 * then authorizes only mynotes or sudo group members.  The installed binary
 * is root-owned setuid so pam_unix can use the normal Ubuntu PAM stack; it
 * never executes a shell or accepts options other than the user name.
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <grp.h>
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>

/* Ubuntu runtime images may have libpam but not libpam development headers.
 * These are the stable declarations needed by this tiny program. */
typedef struct pam_handle pam_handle_t;
struct pam_message { int msg_style; const char *msg; };
struct pam_response { char *resp; int resp_retcode; };
struct pam_conv { int (*conv)(int, const struct pam_message **, struct pam_response **, void *); void *appdata_ptr; };
extern int pam_start(const char *, const char *, const struct pam_conv *, pam_handle_t **);
extern int pam_end(pam_handle_t *, int);
extern int pam_authenticate(pam_handle_t *, int);
extern int pam_acct_mgmt(pam_handle_t *, int);

#define PAM_SUCCESS 0
#define PAM_PROMPT_ECHO_OFF 1
#define PAM_PROMPT_ECHO_ON 2

static char password[1025];

static int valid_username(const char *name) {
  size_t length = strlen(name);
  if (length == 0 || length > 32 || !(islower((unsigned char)name[0]) || name[0] == '_')) return 0;
  for (size_t i = 1; i < length; i++) {
    if (!(islower((unsigned char)name[i]) || isdigit((unsigned char)name[i]) || name[i] == '_' || name[i] == '-')) return 0;
  }
  return 1;
}

static int conversation(int count, const struct pam_message **messages, struct pam_response **responses, void *data) {
  (void)data;
  struct pam_response *answer = calloc((size_t)count, sizeof(*answer));
  if (!answer) return 19;
  for (int i = 0; i < count; i++) {
    if (messages[i]->msg_style == PAM_PROMPT_ECHO_OFF) {
      answer[i].resp = strdup(password);
      if (!answer[i].resp) { free(answer); return 19; }
    } else if (messages[i]->msg_style == PAM_PROMPT_ECHO_ON) {
      answer[i].resp = strdup("");
      if (!answer[i].resp) { free(answer); return 19; }
    }
  }
  *responses = answer;
  return PAM_SUCCESS;
}

static int in_group(const char *user, gid_t primary, const char *group_name) {
  struct group *group = getgrnam(group_name);
  if (!group) return 0;
  int count = 0;
  getgrouplist(user, primary, NULL, &count);
  if (count <= 0 || count > 256) return 0;
  gid_t *groups = calloc((size_t)count, sizeof(*groups));
  if (!groups) return 0;
  int actual = count;
  int found = getgrouplist(user, primary, groups, &actual) >= 0;
  if (found) {
    found = 0;
    for (int i = 0; i < actual; i++) if (groups[i] == group->gr_gid) { found = 1; break; }
  }
  free(groups);
  return found;
}

int main(int argc, char **argv) {
  if (argc != 2 || !valid_username(argv[1]) || geteuid() != 0) return 1;
  if (!fgets(password, sizeof(password), stdin)) return 1;
  password[strcspn(password, "\r\n")] = '\0';
  if (password[0] == '\0') return 1;

  struct passwd *account = getpwnam(argv[1]);
  if (!account) return 1;
  struct pam_conv conv = { conversation, NULL };
  pam_handle_t *handle = NULL;
  int code = pam_start("mynotes", argv[1], &conv, &handle);
  if (code == PAM_SUCCESS) code = pam_authenticate(handle, 0);
  if (code == PAM_SUCCESS) code = pam_acct_mgmt(handle, 0);
  if (handle) pam_end(handle, code);
  memset(password, 0, sizeof(password));
  if (code != PAM_SUCCESS) return 1;

  int admin = in_group(argv[1], account->pw_gid, "sudo");
  int notes_user = in_group(argv[1], account->pw_gid, "mynotes");
  if (!admin && !notes_user) return 1;
  if (!admin && strcmp(account->pw_shell, "/usr/sbin/nologin") != 0 && strcmp(account->pw_shell, "/sbin/nologin") != 0) return 1;
  puts(admin ? "OK admin" : "OK user");
  return 0;
}
