/**
 * Quote one argument for a POSIX shell. The only way user-controlled strings may enter a command
 * string (SSH exec takes a string, not argv). Plain words stay readable; everything else is wrapped
 * in single quotes, with embedded single quotes as '\''.
 */
export function shellQuote(arg: string): string {
  if (arg === "") return "''";
  // "=" is quoted too: an unquoted NAME=value in command position would be an assignment.
  if (/^[A-Za-z0-9_/.:@%+,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Quote every argument and join with spaces. */
export const shellJoin = (args: string[]) => args.map(shellQuote).join(" ");
