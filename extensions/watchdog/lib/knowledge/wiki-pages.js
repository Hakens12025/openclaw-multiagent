// lib/knowledge/wiki-pages.js — wiki 整页读取(列页 + 按路径取页)。
//
// 整页来自与建索引同一个读页器(wiki-rag-store.readWikiPages):meta 页排除、sourcePath 基准、
// 「不跟随链接」三条规则因此只有一份,页表里的 path 与检索命中的 sourcePath 逐字相同。
//
// 【越界防护 = 白名单精确匹配,不是路径净化】调用方给的 path 从不参与拼接文件路径,只与枚举出来的
// 页表做字符串全等比较。`..`、绝对路径、其它盘符、UNC、反斜杠变体、指向库外的链接,都不可能等于
// 页表里的任何一项 —— 不需要逐种拦截,也就没有漏掉哪一种的问题。
//
// 全文出口与索引同样脱敏:索引里永不出现明文密钥,整页入口不能把它漏回来。

import { redactSecrets } from "../security/secret-redactor.js";
import { readWikiPages, resolveExtraSecrets } from "./wiki-rag-store.js";

function pageTitle(relPath, markdown) {
  return markdown.match(/^#[ \t]+(.+)$/m)?.[1].trim() || relPath.split("/").pop();
}

export async function loadWikiPages() {
  const extraSecrets = await resolveExtraSecrets();
  return (await readWikiPages())
    .map(({ relPath, markdown }) => ({
      path: relPath,
      title: pageTitle(relPath, markdown),
      content: redactSecrets(markdown, { extraSecrets }),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

export async function listWikiPages() {
  return (await loadWikiPages()).map(({ path, title }) => ({ path, title }));
}

export async function readWikiPage(path) {
  return (await loadWikiPages()).find((page) => page.path === path) || null;
}
