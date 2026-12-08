export const CREATED_SECTION_LIMIT = 100;

export function isUnassignedSection(name: string): boolean {
  return ["", "others", "기타", "unassigned", "미분류"].includes(name.replace(/\s/g, "").toLowerCase());
}
