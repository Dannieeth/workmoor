import { graphemePrefix } from "./graphemes.ts";

function concise(text: string, limit: number) {
  if (text.length <= limit) return text;
  const prefix = graphemePrefix(text, limit - 3);
  const whole = /[\p{Script=Latin}\d]/u.test(text[prefix.length] ?? "")
    ? prefix.replace(/\s+[\p{Script=Latin}\d_-]+$/u, "")
    : prefix;
  return whole.trimEnd() + "...";
}

function prose(value: string) {
  return value
    .replace(/<t6_context\b[^>]*>[\s\S]*?(?:<\/t6_context>|$)/gi, " ")
    .replace(/<\/?user_request\b[^>]*>/gi, " ")
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, " ")
    .replace(/\[Image:[^\]]*(?:\]|$)/gi, " ")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/[^\s，。！？]+/gi, " ")
    .replace(/(?:^|\s)(?:~?\/[^/\s]+\/|[A-Z]:\\)[^\s，。！？]+/gm, " ")
    .replace(/\*\*|__|`/g, "")
    .replace(/^[ \t]*(?:[#>*•:：—–-]+[ \t]*|\d+[.)][ \t]+)/gm, "")
    .trim();
}

export function cleanThreadTitle(value: string, limit = 72) {
  const text =
    prose(value.slice(0, 16_384))
      .replace(
        /^(?:act as the [^\n]+ sub-agent for this task\.|new thread|任务描述|任务|task|objective)[:：]?\s*\n+/i,
        "",
      )
      .replace(
        /^(?:implement issue\s*#?\d+(?:\s*\([^)]+\))?|research|new thread|task)\s*[:：]\s*/i,
        "",
      )
      .trim()
      .split(/[\r\n]/, 1)[0]
      ?.replace(/\s+/g, " ")
      .trim() ?? "";
  return /^(?:new thread|worker task|新会话|新建会话)$/i.test(text) ? "" : concise(text, limit);
}

export function threadProgress(value: string) {
  const text = prose(value.slice(0, 4096).replace(/^\s*#{1,6}\s+[^\n]+\n+(?=\s*\S)/, ""))
    .replace(
      /^(?:summary|progress|done|总结|进展|完成情况|已完成并提交[，, ]*工作树干净)(?:[。.!！:：\s]+|$)/i,
      "",
    )
    .trim();
  const sentence = text.split(/(?<=[。！？])|(?<=[.!?])\s|\n\s*\n/, 1)[0] ?? "";
  return concise(sentence.replace(/\s+/g, " ").trim(), 110);
}
