export { compactCount, joinedDate } from "@/shared/format";
import { displayUrl, safeHref } from "@/shared/text";

export function displayUrlSafe(url: string): string {
  const href = safeHref(url);
  return href ? displayUrl(href) : url;
}
