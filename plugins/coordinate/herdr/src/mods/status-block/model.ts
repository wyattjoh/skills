/** The watcher's current unreachable-machine names for one domain. */
export const unreachableOutput = (text: string, domain: string): string[] => {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
    const row = value as Record<string, unknown>;
    const unreachable = row.unreachable;
    if (
      row.domain !== domain ||
      !Array.isArray(unreachable) ||
      !unreachable.every((machine: unknown) => typeof machine === "string" && machine !== "")
    )
      return [];
    return [...new Set(unreachable as string[])];
  } catch {
    return [];
  }
};
