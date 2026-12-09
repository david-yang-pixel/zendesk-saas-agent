/**
 * Fills `{name}` placeholders in a translated string; an unknown placeholder is left as written.
 * Only own keys count, so `{toString}` is never read from the prototype. (`Object.hasOwn` needs
 * a newer lib than this project targets.)
 */
export function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match))
}
