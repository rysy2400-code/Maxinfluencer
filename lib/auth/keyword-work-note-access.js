/** The current-user response exposes the signed-in username when switching accounts. */
export function isBinAdminAccount(user) {
  const signedInUsername = user?.realUser?.username ?? user?.username;
  return signedInUsername === "Bin" && user?.isAdmin === true;
}

/** Authorize using the verified platform account ID, since usernames are scoped to companies. */
export function canViewKeywordWorkNotes(auth) {
  return isBinAdminAccount(auth) && Number(auth.realUser?.advertiserUserId) === 1;
}
