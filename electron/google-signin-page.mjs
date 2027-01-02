// The tab Google lands on after sign-in. Same page as the open-PC hand-off. Meta refresh needs no script, so the CSP stays script-free.
import { handOffPage } from "./tab-page.cjs";
import { translate } from "./i18n.mjs";

export const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'";

export function signInPage({ locale = "en", title, body = "", next }) {
  const signedIn = title === translate("en", "google.signedIn") || title === translate("ko", "google.signedIn");
  return handOffPage({ lang: locale, heading: title ?? "", help: body ?? "", checked: signedIn, next });
}
