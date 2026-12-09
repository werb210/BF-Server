// BF_SERVER_LINKEDIN_ONE_TOKEN_v1 - one LinkedIn app (Boreal Portal Pages) serves Ads, Lead Sync, events AND social
// posting. LinkedIn replaces a member's earlier token for an app when the member signs in again with a different set
// of permissions, so connecting Social after Ads broke Lead Sync ("Could not authenticate"). Both connects now ask for
// the same full set, and each saves the new sign-in for the other.
export const ADS_SCOPES = ["r_marketing_leadgen_automation", "rw_conversions", "rw_dmp_segments", "r_ads", "r_ads_reporting", "rw_ads",
  "r_organization_admin", "rw_events", "r_events", "w_organization_social"];
export const SOCIAL_SCOPES_ON_ADS_APP = ["r_basicprofile", "w_member_social", "r_organization_social", "rw_organization_admin"];
export const FULL_ADS_APP_SCOPES = Array.from(new Set([...ADS_SCOPES, ...SOCIAL_SCOPES_ON_ADS_APP]));
