import type { CommunityMessages } from "./en.js";

const zhCN: CommunityMessages = {
  "use.title": "用 Pack 新建项目",
  "use.name": "名称",
  "use.packId": "Pack ID",
  "use.author": "作者",
  "use.components": "组件代码",
  "use.instructions": "Agent 指令",
  "use.included": "包含",
  "use.none": "不包含",
  "use.action": "新建项目",
  "use.downloading": "下载中",
  "use.needs.pro": "需要 Pro 或 Ultra 订阅，或使用兑换码。",
  "use.needs.ultra": "需要 Ultra 订阅，或使用兑换码。",
  "use.needs.invite": "需要使用兑换码。",
  "use.code": "输入兑换码",
  "use.redeem": "兑换",

  "handle.label": "用户名",
  "handle.rule": "使用 2 到 32 个小写字母或数字，中间可以用单个连字符分隔。",
  "profile.title": "编辑资料",
  "profile.name": "昵称",
  "profile.bio": "个人简介",
  "profile.changePicture": "更换头像",
  "profile.pictureTooLarge": "请选择不超过 2 MB 的图片。",
  "profile.saving": "保存中",

  "prompt.new": "帮我准备一个社区 Pack。先问我想分享什么，再选文件。暂时不要上传。",
  "prompt.update": "帮我准备更新 Pack {packId}。先问我想改什么，暂时不要上传。",

  "error.signIn": "请重新登录 Hypit 账号。",
  "error.handleReserved": "这个用户名已被保留。",
  "error.handleTaken": "这个用户名已被使用。",
  "error.handleLocked": "提交过 Pack 后不能修改用户名。",
  "error.blocked": "该账号不能投稿和评论。",
  "error.rateLimited": "操作过于频繁，请稍后再试。",
  "error.notFound": "未找到该 Pack。",
  "error.takenDown": "这个 Pack 已下架。",
  "error.unavailable": "社区暂时不可用，请稍后再试。",
  "error.codeNotFound": "兑换码不存在。",
  "error.codeExpired": "兑换码已过期。",
  "error.codeDisabled": "兑换码已停用。",
  "error.codeUsedUp": "兑换码已用完。",
  "error.grantRevoked": "授权已被撤销。",
};

export default zhCN;
