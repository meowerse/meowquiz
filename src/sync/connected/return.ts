export const TX_KEY = "meowquiz:oidc-tx";

/**
 * Cheap and synchronous, with no imports: does this page load carry an OAuth return that WE
 * started? Normal offline startup never loads the sign-in code or touches the network.
 */
export function isSignInReturn(): boolean {
  try {
    return sessionStorage.getItem(TX_KEY) !== null && /[?&](code|error)=/.test(location.search);
  } catch {
    return false;
  }
}
