package validator

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateGitURL(t *testing.T) {
	cases := map[string]bool{
		// Allowed transports: http, https, git, ssh (plus scp-like git@ SSH).
		"https://github.com/user/repo.git":  true,
		"http://gitlab.com/a/b.git":         true,
		"git@github.com:user/repo.git":      true,
		"git://host/user/repo.git":          true,
		"ssh://git@host/user/repo.git":      true,
		"https://example.com/deep/path.git": true,
		// Rejected: missing .git suffix / not a URL.
		"https://github.com/user/repo": false, // no .git suffix and not matched by regex
		"not a url":                    false,
		"":                             false,
		// Rejected: unsafe transports, even with a .git path.
		"ftp://host/x.git":       false,
		"file:///etc/passwd.git": false,
		"ext::sh -c whoami":      false,
		// Rejected: percent-encoded control characters in the path, which
		// git:// would write to the socket decoded.
		"git://host:6379/x%0d%0aFLUSHALL%0d%0a.git": false,
		"git://host/x%00host=other.git":             false,
		"https://host/a%0Ab.git":                    false,
		"https://host/a%20b.git":                    true,
	}
	for in, want := range cases {
		if got := ValidateGitURL(in); got != want {
			t.Errorf("ValidateGitURL(%q)=%v want %v", in, got, want)
		}
	}
}

func TestValidateTagName(t *testing.T) {
	if !ValidateTagName("production") {
		t.Error("valid tag rejected")
	}
	if ValidateTagName("") {
		t.Error("empty tag accepted")
	}
	if ValidateTagName("bad tag") {
		t.Error("tag with space accepted")
	}
}

func TestValidateColor(t *testing.T) {
	cases := map[string]bool{
		"#ffffff": true,
		"#000000": true,
		"#AbC123": true,
		"ffffff":  false, // missing #
		"#fff":    false, // too short
		"#gggggg": false, // non-hex
		"":        false,
	}
	for in, want := range cases {
		if got := ValidateColor(in); got != want {
			t.Errorf("ValidateColor(%q)=%v want %v", in, got, want)
		}
	}
}

func TestValidateURL(t *testing.T) {
	if !ValidateURL("https://example.com/path") {
		t.Error("valid URL rejected")
	}
	if ValidateURL("not-a-uri") {
		t.Error("invalid URL accepted")
	}
}

func TestParseInt(t *testing.T) {
	if ParseInt("42", 1) != 42 {
		t.Error("valid int")
	}
	if ParseInt("", 7) != 7 {
		t.Error("empty should return default")
	}
	if ParseInt("abc", 3) != 3 {
		t.Error("invalid should return default")
	}
}

func TestValidatorInstance(t *testing.T) {
	Init()
	if GetValidator() == nil {
		t.Fatal("GetValidator returned nil")
	}
	type s struct {
		Name string `validate:"required"`
	}
	if err := ValidateStruct(&s{}); err == nil {
		t.Error("expected validation error for missing required field")
	}
	if err := ValidateStruct(&s{Name: "x"}); err != nil {
		t.Errorf("unexpected error: %v", err)
	}
}

func TestIsRepoStoragePath(t *testing.T) {
	base := filepath.Join(t.TempDir(), "repos")
	shards := filepath.Join(base, "shards")
	cases := map[string]bool{
		filepath.Join(shards, "ab", "cd", "abcd-uuid"):           true,
		filepath.Join(shards, "ab", "cd", "abcd-uuid") + ".wiki": true,
		shards:                                   false, // the shard root itself
		base:                                     false, // the storage root
		filepath.Join(base, "pools"):             false,
		filepath.Join(shards, "..", "..", "ssh"): false,
		filepath.Join(filepath.Dir(base), "ssh"): false,
		"relative/shards/ab/cd/x":                false,
		"":                                       false,
	}
	for in, want := range cases {
		if got := IsRepoStoragePath(base, in); got != want {
			t.Errorf("IsRepoStoragePath(%q)=%v want %v", in, got, want)
		}
	}
	if IsRepoStoragePath("", filepath.Join(shards, "ab")) {
		t.Error("empty base path must never validate")
	}
}

func TestValidateGitURLRejectsEmbeddedCredentials(t *testing.T) {
	cases := map[string]bool{
		"https://user:token@github.com/a/b.git": false,
		"https://ghp_abc123@github.com/a/b.git": false, // token as bare username
		"http://user@host/a/b.git":              false,
		"git://user:pw@host/a/b.git":            false,
		"ssh://git:secret@host/a/b.git":         false,
		"ssh://git@host:2222/a/b.git":           true,
		"git@github.com:user/repo.git":          true,
		"https://github.com/a/b.git\r\nX: y":    false,
		"https://host/a/b.git?token=secret":     false,
		"https://host/a/b.git?":                 false,
		"https://host/a/b.git#frag":             false,
	}
	for in, want := range cases {
		if got := ValidateGitURL(in); got != want {
			t.Errorf("ValidateGitURL(%q)=%v want %v", in, got, want)
		}
	}
}

func TestValidateGitRefName(t *testing.T) {
	cases := map[string]bool{
		"main":                    true,
		"feature/x-1":             true,
		"release/v1.2":            true,
		"user/ünïcode":            true,
		"":                        false,
		"-f":                      false,
		"--upload-pack=evil":      false,
		"a..b":                    false,
		"a//b":                    false,
		"/a":                      false,
		"a/":                      false,
		"a.":                      false,
		"a/.hidden":               false,
		"x.lock":                  false,
		"a/b.lock/c":              false,
		"@":                       false,
		"a@{1}":                   false,
		"has space":               false,
		"tilde~1":                 false,
		"caret^":                  false,
		"colon:x":                 false,
		"glob*":                   false,
		"q?":                      false,
		"br[ack":                  false,
		`back\slash`:              false,
		"ctrl\x01":                false,
		"new\nline":               false,
		"del\x7f":                 false,
		string(make([]byte, 256)): false,
		strings.Repeat("a", 255):  true,
		strings.Repeat("a", 256):  false,
	}
	for in, want := range cases {
		if got := ValidateGitRefName(in); got != want {
			t.Errorf("ValidateGitRefName(%q)=%v want %v", in, got, want)
		}
	}
}

func TestValidateCommitSHA(t *testing.T) {
	cases := map[string]bool{
		"0123456789abcdef0123456789abcdef01234567":                         true,
		"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef": true,
		"0123456789ABCDEF0123456789abcdef01234567":                         false,
		"-123456789abcdef0123456789abcdef01234567":                         false,
		"abc": false,
		"":    false,
	}
	for in, want := range cases {
		if got := ValidateCommitSHA(in); got != want {
			t.Errorf("ValidateCommitSHA(%q)=%v want %v", in, got, want)
		}
	}
}

func TestValidateRepositoryName(t *testing.T) {
	cases := map[string]bool{
		"my-repo":                 true,
		"My Repo (fork)":          true,
		"":                        false,
		"   ":                     false,
		"evil\r\nBcc: x@y.z":      false,
		"line\nbreak":             false,
		"tab\tname":               false,
		"sep arator":              false,
		string(make([]byte, 256)): false,
		strings.Repeat("a", 255):  true,
		strings.Repeat("a", 256):  false,
	}
	for in, want := range cases {
		if got := ValidateRepositoryName(in); got != want {
			t.Errorf("ValidateRepositoryName(%q)=%v want %v", in, got, want)
		}
	}
}
