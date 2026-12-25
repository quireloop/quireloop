// Token auth over HTTPS, in the one form every major host accepts:
// username "git", token as the password. GitHub and GitLab take a PAT as
// the password with any username, and some hosts require exactly "git" +
// token. (Token-as-username with an empty password — the previous form here —
// works on GitHub but not everywhere.)
//
// Only for a git too old for authEnv below: an address with the token in it is
// an argument to git, and every account on the machine can read another
// process's arguments (ps, /proc/<pid>/cmdline).
export function withToken(gitUrl, token) {
  const url = new URL(gitUrl);
  if (token) {
    url.username = 'git';
    url.password = token;
  }
  return url.toString();
}

// Strips embedded credentials before ever showing a remote URL back to the
// user or storing it somewhere that isn't the credentials file itself.
export function withoutToken(gitUrl) {
  const url = new URL(gitUrl);
  url.username = '';
  url.password = '';
  return url.toString();
}

// The same credentials, handed to git through its environment instead, which
// other accounts on the server cannot read. git reads configuration from
// GIT_CONFIG_COUNT/KEY/VALUE since 2.31.
export function authEnv(token) {
  if (!token) return {};
  const basic = Buffer.from(`git:${token}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}
