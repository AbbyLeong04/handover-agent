import api, { route } from '@forge/api';

export function messageLogger(payload){
  console.log(`Logging message: ${payload.message}`);
}


export async function analyzeHandover(payload) {
  const userName = payload.userName;
  console.log(`analyzeHandover called with userName: ${userName}`);

  // ---------- 1. 用名字找到这个人 ----------
  const userRes = await api.asApp().requestJira(
    route`/rest/api/3/user/search?query=${userName}`
  );

  if (!userRes.ok) {
    const text = await userRes.text();
    console.error(`User search failed: ${userRes.status} ${text}`);
    return { error: `Could not search users (status ${userRes.status}).` };
  }

  const users = await userRes.json();
  // 只要真人账号，排除 app / bot 账号
  const humans = users.filter((u) => u.accountType === 'atlassian');

  if (humans.length === 0) {
    return { error: `No user found with the name "${userName}".` };
  }

  const person = humans[0];
  console.log(`Found user: ${person.displayName} (${person.accountId})`);

  // ---------- 2. 用 JQL 拿他还没完成的任务 ----------
  const jql = `assignee = "${person.accountId}" AND statusCategory != Done ORDER BY updated DESC`;

  const searchRes = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jql: jql,
      maxResults: 50,
      fields: [
        'summary',
        'status',
        'project',
        'updated',
        'description',
        'comment',
        'issuelinks',
        'subtasks',
        'parent',
      ],
    }),
  });

  if (!searchRes.ok) {
    const text = await searchRes.text();
    console.error(`JQL search failed: ${searchRes.status} ${text}`);
    return { error: `Could not search work items (status ${searchRes.status}).` };
  }

  const data = await searchRes.json();

  // ---------- 3. 整理成精简的格式，再交给 Rovo ----------
  const workItems = data.issues.map((issue) => {
    const gaps = detectJiraGaps(issue);
    const isInProgress = issue.fields.status.statusCategory.key === 'indeterminate';
    const riskScore =
      gaps.reduce((sum, gap) => sum + gap.score, 0) + (isInProgress && gaps.length > 0 ? 2 : 0);

    return {
      key: issue.key,
      summary: issue.fields.summary,
      status: issue.fields.status.name,
      project: issue.fields.project.name,
      updated: issue.fields.updated,
      riskScore: riskScore,
      gaps: gaps.map((gap) => ({
        rule: gap.rule,
        evidence: gap.evidence,
        question: gap.question,
      })),
    };
  });

  // 风险高的排前面
  workItems.sort((a, b) => b.riskScore - a.riskScore);

  const totalGaps = workItems.reduce((sum, item) => sum + item.gaps.length, 0);
  console.log(
    `Found ${workItems.length} open work items and ${totalGaps} knowledge gaps for ${person.displayName}`
  );

  return {
    person: { name: person.displayName, accountId: person.accountId },
    openWorkCount: workItems.length,
    totalGaps: totalGaps,
    workItems: workItems,
  };
}

// ================== 缺口检测规则（纯代码，不靠 AI） ==================

const SILENT_DAYS = 14;        // R1：超过几天没留言算沉默
const MIN_SUMMARY_LENGTH = 10; // R2：标题少于几个字符算太短

function detectJiraGaps(issue) {
  const f = issue.fields;
  const gaps = [];

  // ---------- R1：进行中，但没有留言或很久没更新 ----------
  if (f.status.statusCategory.key === 'indeterminate') {
    const comments = (f.comment && f.comment.comments) || [];

    if (comments.length === 0) {
      gaps.push({
        rule: 'R1_SILENT_IN_PROGRESS',
        score: 3,
        evidence: 'In progress, but has no comments at all.',
        question: `What is the current progress of ${issue.key}, and what is the next step?`,
      });
    } else {
      const lastCommentDate = new Date(
        Math.max(...comments.map((c) => new Date(c.created).getTime()))
      );
      const daysSince = daysBetween(lastCommentDate, new Date());

      if (daysSince > SILENT_DAYS) {
        gaps.push({
          rule: 'R1_SILENT_IN_PROGRESS',
          score: 3,
          evidence: `In progress, but the last comment was ${daysSince} days ago.`,
          question: `What has happened on ${issue.key} since the last update, and what is the next step?`,
        });
      }
    }
  }

  // ---------- R2：没有说明，或标题太短看不懂 ----------
  const descriptionText = extractText(f.description).trim();
  const summaryText = (f.summary || '').trim();

  if (descriptionText.length === 0 || summaryText.length < MIN_SUMMARY_LENGTH) {
    const reasons = [];
    if (descriptionText.length === 0) reasons.push('no description');
    if (summaryText.length < MIN_SUMMARY_LENGTH) reasons.push(`very short title ("${summaryText}")`);

    gaps.push({
      rule: 'R2_MISSING_CONTEXT',
      score: 2,
      evidence: `Missing context: ${reasons.join(' and ')}.`,
      question: `What problem is ${issue.key} solving, and what does "done" look like?`,
    });
  }

  // ---------- R4：孤立任务，没有任何连接 ----------
  const linkCount = (f.issuelinks || []).length;
  const subtaskCount = (f.subtasks || []).length;
  const hasParent = Boolean(f.parent);

  if (linkCount === 0 && subtaskCount === 0 && !hasParent) {
    gaps.push({
      rule: 'R4_ISOLATED',
      score: 1,
      evidence: 'Not linked to any other work item, subtask or parent.',
      question: `Where can the successor find related material for ${issue.key} (docs, designs, conversations)?`,
    });
  }

  return gaps;
}

// Jira 的 description 是 ADF（一种 JSON 树），这个函数把里面所有文字取出来
function extractText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.text || '';
  if (Array.isArray(node.content)) {
    return node.content.map(extractText).join(' ');
  }
  return '';
}

function daysBetween(earlier, later) {
  const MS_PER_DAY = 1000 * 60 * 60 * 24;
  return Math.floor((later.getTime() - earlier.getTime()) / MS_PER_DAY);
}
