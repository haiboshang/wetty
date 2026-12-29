CC ?= gcc
CFLAGS ?= -O2 -Wall -Wextra -Werror -fPIE
LDFLAGS ?= -Wl,-z,relro,-z,now -pie

bin/mynotes-pam-auth: pam-helper.c
	mkdir -p bin
	$(CC) $(CFLAGS) $(LDFLAGS) -o $@ $< -Wl,-l:libpam.so.0

build: bin/mynotes-pam-auth

clean:
	rm -rf bin
