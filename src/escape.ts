/**
 * Line-oriented display text: a control character is escaped instead of being
 * sent to the terminal. Paths and snippets come from untrusted repositories,
 * where a newline can forge an extra log line and an ANSI escape can move the
 * cursor, retitle the window, or hide text.
 */
export function escapeControlChars(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]/g, (ch) => {
    switch (ch) {
      case "\n":
        return "\\n";
      case "\r":
        return "\\r";
      case "\t":
        return "\\t";
      default:
        return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
    }
  });
}
