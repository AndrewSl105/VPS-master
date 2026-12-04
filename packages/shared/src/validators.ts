/** compose project name: lowercase, digits, dashes; used as `docker compose -p <slug>`. */
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Conservative subset of git-check-ref-format: no "..", no leading "-", no spaces/control chars. */
export const BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._\-/]{1,200}(?<![./])$/;

export const HOSTNAME_RE = /^(?=.{1,253}$)(?!-)([a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$/i;

/** POSIX-ish env var names. */
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
