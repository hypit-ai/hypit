export const communityEn = {
  // Categories, named as on the community page

  // Categories, named as on the community page
  "category.creator-styles": "Creator Styles",
  "category.launch-video": "Launch Video",
  "category.faceless": "Faceless",
  "category.fan-edits": "Fan Edits",
  "category.talking-head-ugc": "Talking Head & UGC",
  "category.effects-motion": "Effects & Motion",
  "category.audio-sfx": "Audio & SFX",
  "category.components": "Components",

  // Who may download a Pack
  "access.free": "Free",
  "access.pro": "Pro",
  "access.ultra": "Ultra",
  "access.invite": "Redeem code",

  // New project from a Pack
  "use.title": "New project from Pack",
  "use.name": "Name",
  "use.packId": "Pack ID",
  "use.author": "Author",
  "use.components": "Component code",
  "use.instructions": "Agent instructions",
  "use.included": "Included",
  "use.none": "None",
  "use.action": "Create project",
  "use.downloading": "Downloading",
  "use.needs.pro": "Needs a Pro or Ultra subscription, or a redeem code.",
  "use.needs.ultra": "Needs an Ultra subscription or a redeem code.",
  "use.needs.invite": "Needs a redeem code.",
  "use.code": "Redeem code",
  "use.redeem": "Redeem",

  // Username and profile
  "handle.label": "Username",
  "handle.rule": "Use 2 to 32 lowercase letters or digits, with single hyphens only between them.",
  "profile.title": "Edit profile",
  "profile.name": "Display name",
  "profile.bio": "Bio",
  "profile.changePicture": "Change picture",
  "profile.pictureTooLarge": "Choose a picture of up to 2 MB.",
  "profile.saving": "Saving",

  // Submission: what goes in
  "submit.source": "Trusted directory or ZIP · absolute path",
  "submit.next": "Check files",
  "submit.heading": "Submit Pack",
  "submit.packId": "Pack ID",

  "submit.action": "Submit",
  "submit.uploading": "Uploading",
  "submit.checking": "Checking",

  // Notices
  "notice.submitted": "Submitted “{title}”",
  "notice.invalid": "“{title}” did not pass the check",
  "notice.notFinished": "The submission of “{title}” did not finish",
  "notice.view": "View",

  // Answers of the community API
  "error.signIn": "Sign in to Hypit again.",
  "error.handleReserved": "This username is reserved.",
  "error.handleTaken": "This username is taken.",
  "error.handleLocked": "The username cannot change after the first submission.",
  "error.blocked": "This account can’t submit or comment.",
  "error.packIdForbidden": "This Pack ID cannot be used.",
  "error.restrictedForbidden": "This account can’t publish restricted content.",
  "error.submissionsClosed": "Submissions are not open to this account yet.",
  "error.submissionInProgress": "This Pack already has a submission in review. Withdraw it first.",
  "error.rateLimited": "Too many requests. Try again later.",
  "error.notFound": "Pack not found.",
  "error.takenDown": "This Pack is no longer available.",
  "error.unavailable": "The community is unavailable right now. Try again later.",
  "error.codeNotFound": "Code not found.",
  "error.codeExpired": "Code expired.",
  "error.codeDisabled": "Code disabled.",
  "error.codeUsedUp": "Code already used up.",
  "error.grantRevoked": "Access was revoked.",
} as const;

export type CommunityMessages = Readonly<Record<keyof typeof communityEn, string>>;
