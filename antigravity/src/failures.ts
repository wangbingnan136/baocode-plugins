import { resolveLocalized, type LocalizedText } from "@baocode/kernel-sdk";

/** What Google's failures come down to, and what the user can do. The first that fits is told. */
const TIPS: ReadonlyArray<[RegExp, LocalizedText]> = [
  [
    /does not support Google TOS/i,
    {
      en: "Google no longer takes this version of agy. Update the CLI in Plugins → Antigravity.",
      zh: "这个版本的 agy 太旧，Google 不再接受了。请在「插件 → Antigravity」里更新 CLI。",
      vi: "Google không còn chấp nhận phiên bản agy này. Hãy cập nhật CLI trong Plugin → Antigravity.",
    },
  ],
  [
    /verify your (account|identity|age|email)|needs? to be verified|complete verification|verification required/i,
    {
      en: "Google wants this account verified: do so in the browser, then send the message again.",
      zh: "Google 要求先验证这个账号：在浏览器里完成验证，再重发这条消息。",
      vi: "Google yêu cầu xác minh tài khoản này: hãy xác minh trong trình duyệt rồi gửi lại.",
    },
  ],
  [
    /Prohibited Use policy|prompt could not be submitted|sensitive words/i,
    {
      en: "Google's content filter stopped this message; neither quota nor network is to blame. Put it another way.",
      zh: "这条消息被 Google 的内容审核拦下了，跟额度和网络无关。换个说法再试。",
      vi: "Bộ lọc nội dung của Google đã chặn tin nhắn này, không phải do hạn mức hay mạng. Hãy diễn đạt cách khác.",
    },
  ],
  [
    /exhausted your (quota|capacity)|quota (will reset|exceeded|limit)|QUOTA_EXHAUSTED|out of quota/i,
    {
      en: "The quota is used up: wait until it resets, or go on with another model or account.",
      zh: "额度用完了：等它恢复，或者换个模型、换个账号继续。",
      vi: "Đã hết hạn mức: hãy đợi đến khi được đặt lại, hoặc dùng mô hình hay tài khoản khác.",
    },
  ],
  [
    /\b429\b|rate.?limit|too many requests|RESOURCE_EXHAUSTED/i,
    {
      en: "Too many requests at once. Try again in a minute or two.",
      zh: "请求太密，被 Google 暂时限流。等一两分钟再试。",
      vi: "Quá nhiều yêu cầu cùng lúc. Hãy thử lại sau một hai phút.",
    },
  ],
  [
    /\b50[234]\b|unavailable|overloaded|high demand|MODEL_CAPACITY/i,
    {
      en: "Google is overloaded at the moment; nothing is wrong on your side. Try again in a few minutes.",
      zh: "Google 那边暂时忙不过来，不是你的问题。过几分钟再试，不用改设置。",
      vi: "Google đang quá tải, không phải lỗi phía bạn. Hãy thử lại sau vài phút.",
    },
  ],
  [
    /deadline exceeded|timed? ?out|unexpected EOF|connection (reset|refused)|broken pipe|ECONN|no such host|dial tcp|\bproxy|\bTLS\b|handshake/i,
    {
      en: "Google could not be reached: see that your proxy is running and its node works, then try again.",
      zh: "没连上 Google：看看代理软件有没有开、节点通不通，然后再试。",
      vi: "Không kết nối được tới Google: hãy kiểm tra proxy và nút mạng rồi thử lại.",
    },
  ],
  [
    /not available in your|unsupported (location|region|country)|PERMISSION_DENIED|\b403\b/i,
    {
      en: "Your account's region or plan does not allow this. Another network will not help; try another model.",
      zh: "账号所在地区或订阅不支持这样用，换网络没用，可以换个模型试试。",
      vi: "Khu vực hoặc gói của tài khoản không cho phép. Đổi mạng cũng vô ích; hãy thử mô hình khác.",
    },
  ],
];

/** `error` as Google said it, and below it in the user's language what to do, where that is known. */
export function explained(error: string, locale: string): string {
  const tip = TIPS.find(([pattern]) => pattern.test(error))?.[1];
  return tip ? `${error}\n\n${resolveLocalized(tip, locale)}` : error;
}
