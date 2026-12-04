// Account deletion stays off until the owner confirms the data retention policy. While false, Settings shows the
// action disabled and never calls /auth/account/delete. The server answers 503 ACCOUNT_RETENTION_POLICY_REQUIRED
// on its own while it has no retention policy either.
export const ACCOUNT_DELETION_ENABLED = false;
