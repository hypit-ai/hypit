export const communityEn = {
  // Categories, named as on the community page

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
  "submit.heading": "Submit Pack",
  "submit.project": "Project",
  "submit.chooseProject": "Choose a project",
  "submit.publishedVersion": "Published version",
  "submit.content": "Content",
  "submit.wholeProject": "Complete project",
  "submit.selectedItems": "Components and assets",
  "submit.components": "Components",
  "submit.assets": "Assets",
  "submit.noItems": "This project has no components or assets.",
  "submit.packId": "Pack ID",
  "submit.idRule": "Use 2 to 48 lowercase letters or digits, with single hyphens only between them.",
  "submit.next": "Next",
  "submit.building": "Preparing",
  "submit.exporting": "Exporting video",

  // Submission: details
  "submit.title": "Title",
  "submit.summary": "Summary",
  "submit.tags": "Tags",
  "submit.choose": "Choose",
  "submit.searchTags": "Search tags",
  "submit.noTags": "No matching tags",
  "submit.cover": "Cover",
  "submit.video": "Finished video",
  "submit.access": "Who can download",
  "submit.required": "Required",
  "submit.back": "Back",
  "submit.action": "Submit",
  "submit.uploading": "Uploading",
  "submit.checking": "Checking",
  "submit.failed": "The check did not finish. Submit it again.",
  "submit.withdrawn": "This submission was withdrawn.",

  // Notices
  "notice.submitted": "“{title}” is in review",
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
