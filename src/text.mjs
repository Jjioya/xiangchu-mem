// 中文分词与凭据打码 —— 纯函数，无依赖
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff]/u;

/** 应用层 bigram：连续汉字生成相邻两字 token，非汉字段按词切分 */
export function bigram(text) {
  const chars = [...String(text ?? '')];
  const out = [];
  let i = 0;
  while (i < chars.length) {
    if (CJK.test(chars[i])) {
      let j = i;
      while (j < chars.length && CJK.test(chars[j])) j++;
      const run = chars.slice(i, j);
      for (let k = 0; k + 1 < run.length; k++) out.push(run[k] + run[k + 1]);
      if (run.length === 1) out.push(run[0]);
      i = j;
    } else {
      let j = i;
      while (j < chars.length && !CJK.test(chars[j])) j++;
      const chunk = chars.slice(i, j).join('');
      for (const w of chunk.split(/[^\p{L}\p{N}_]+/u)) if (w) out.push(w.toLowerCase());
      i = j;
    }
  }
  return out.join(' ');
}

/** 查询切出来的二字组，按出现顺序去重（主通道和兜底通道共用同一份 token） */
export function queryTokens(q) {
  const out = [];
  for (const t of bigram(q).split(' ')) if (t && !out.includes(t)) out.push(t);
  return out;
}

/** 把用户查询转成安全的 FTS5 短语串（token 全部加引号，运算符无效化） */
export function ftsQuery(q) {
  const tokens = queryTokens(q);
  if (!tokens.length) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
}

/** 单字汉字查询：bigram 无 token，退 LIKE */
export function isSingleHan(q) {
  const chars = [...String(q ?? '')];
  return chars.length === 1 && CJK.test(chars[0]);
}

export function likePattern(q) {
  return '%' + String(q).replace(/[\\%_]/g, (m) => '\\' + m) + '%';
}

/** 凭据打码：按长度分档，<12 位不留前缀 */
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b[0-9a-f]{40,64}\b/gi,
  /\b(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi,
  /\bBearer\s+[A-Za-z0-9._-]{10,}/gi,
];

export function maskCredentials(text) {
  let body = String(text ?? '');
  let masked = false;
  for (const re of SECRET_PATTERNS) {
    body = body.replace(re, (m) => {
      masked = true;
      const len = m.length;
      if (len >= 12) return `${m.slice(0, 4)}***（长度 ${len}）`;
      return `***（长度 ${len}）`;
    });
  }
  return { body, masked };
}
