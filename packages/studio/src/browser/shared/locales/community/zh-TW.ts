import type { CommunityMessages } from "./en.js";

const zhTW: CommunityMessages = {
  "use.title": "用 Pack 新增專案",
  "use.name": "名稱",
  "use.packId": "Pack ID",
  "use.author": "作者",
  "use.components": "元件程式碼",
  "use.instructions": "Agent 指令",
  "use.included": "包含",
  "use.none": "不包含",
  "use.action": "新增專案",
  "use.downloading": "下載中",
  "use.needs.pro": "需要 Pro 或 Ultra 訂閱，或使用兌換碼。",
  "use.needs.ultra": "需要 Ultra 訂閱，或使用兌換碼。",
  "use.needs.invite": "需要使用兌換碼。",
  "use.code": "輸入兌換碼",
  "use.redeem": "兌換",

  "handle.label": "使用者名稱",
  "handle.rule": "使用 2 到 32 個小寫字母或數字，中間可以用單個連字號分隔。",
  "profile.title": "編輯資料",
  "profile.name": "暱稱",
  "profile.bio": "個人簡介",
  "profile.changePicture": "更換頭像",
  "profile.pictureTooLarge": "請選擇不超過 2 MB 的圖片。",
  "profile.saving": "儲存中",

  "prompt.new": "幫我準備一個社群 Pack。先問我想分享什麼，再選擇檔案。暫時不要上傳。",
  "prompt.update": "幫我準備更新 Pack {packId}。先問我想改什麼，暫時不要上傳。",

  "error.signIn": "請重新登入 Hypit 帳號。",
  "error.handleReserved": "這個使用者名稱已被保留。",
  "error.handleTaken": "這個使用者名稱已被使用。",
  "error.handleLocked": "提交過 Pack 後無法修改使用者名稱。",
  "error.blocked": "此帳號無法投稿和留言。",
  "error.rateLimited": "操作過於頻繁，請稍後再試。",
  "error.notFound": "找不到該 Pack。",
  "error.takenDown": "這個 Pack 已下架。",
  "error.unavailable": "社群暫時無法使用，請稍後再試。",
  "error.codeNotFound": "兌換碼不存在。",
  "error.codeExpired": "兌換碼已過期。",
  "error.codeDisabled": "兌換碼已停用。",
  "error.codeUsedUp": "兌換碼已用完。",
  "error.grantRevoked": "授權已被撤銷。",
};

export default zhTW;
