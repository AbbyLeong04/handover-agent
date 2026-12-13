import api, { route } from '@forge/api';

// 只有设定了 DEBUG_LOGS=true 的环境（development）才印出详细日志。
// 详细日志会包含人名、accountId、页面标题，所以 production 不印。
const DEBUG_LOGS = process.env.DEBUG_LOGS === 'true';

function debugLog(message) {
  if (DEBUG_LOGS) {
    console.log(message);
  }
}

// 分析的核心逻辑：analyze 和 create 两个 action 都会用到
async function runHandoverAnalysis(userName) {
  debugLog(`runHandoverAnalysis called with userName: ${userName}`);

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
  debugLog(`Found user: ${person.displayName} (${person.accountId})`);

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
  debugLog(
    `Found ${workItems.length} open work items and ${totalGaps} knowledge gaps for ${person.displayName}`
  );

  // ---------- 4. 知识集中度（看历史，不看单个任务） ----------
  const knowledgeConcentration = await detectKnowledgeConcentration(person);

  // ---------- 5. Confluence 页面缺口 ----------
  const confluencePages = await detectConfluenceGaps(person);

  // ---------- 6. 分类：风险类别 → 工作领域（项目 / 空间） ----------
  const categories = buildHandoverCategories(workItems, confluencePages, knowledgeConcentration);
  const totalQuestions = categories.reduce((sum, cat) => sum + cat.count, 0);
  console.log(`Categories: ${categories.map((cat) => `${cat.id}=${cat.count}`).join(', ')}`);

  return {
    person: { name: person.displayName, accountId: person.accountId },
    openWorkCount: workItems.length,
    totalQuestions: totalQuestions,
    categories: categories,
    workItemsWithoutGaps: workItems
      .filter((item) => item.gaps.length === 0)
      .map((item) => `${item.key}: ${item.summary}`),
    pagesWithoutGaps: confluencePages
      .filter((page) => page.gaps.length === 0)
      .map((page) => page.title),
  };
}

// ================== Action ①：分析（聊天用） ==================

export async function analyzeHandover(payload) {
  const result = await runHandoverAnalysis(payload.userName);
  if (result.error) return result;

  return {
    ...result,
    departureDate: payload.departureDate || null,
    daysLeft: calculateDaysLeft(payload.departureDate),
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


// ================== 知识集中度（统计历史数据） ==================

const LOOKBACK_DAYS = 365;           // 看过去多少天
const MIN_PERSON_RESOLVED = 5;       // 这个人至少要处理过几个，才值得判断
const CONCENTRATION_THRESHOLD = 0.5; // 占比达到多少算"集中"（0.5 = 50%）

async function detectKnowledgeConcentration(person) {
  // ① 拿这个人过去一年完成的任务（只要 project 字段就够了）
  // 先看过去一年；如果过去一年什么都没有（例如数据很旧），就改看全部历史
  let timeFilter = ` AND resolved >= -${LOOKBACK_DAYS}d`;
  let periodLabel = `in the last ${LOOKBACK_DAYS} days`;

  const baseJql = `assignee = "${person.accountId}" AND statusCategory = Done`;
  let personIssues = await searchAllIssues(baseJql + timeFilter, ['project'], 5);

  if (personIssues.length === 0) {
    console.log(`Concentration: nothing resolved ${periodLabel}, falling back to all history`);
    timeFilter = '';
    periodLabel = 'across all recorded history';
    personIssues = await searchAllIssues(baseJql, ['project'], 5);
  }

  debugLog(
    `Concentration: ${person.displayName} resolved ${personIssues.length} items ${periodLabel}`
  );

  // ② 按项目分组计数
  const countsByProject = {};
  for (const issue of personIssues) {
    const project = issue.fields.project;
    if (!countsByProject[project.key]) {
      countsByProject[project.key] = { key: project.key, name: project.name, personResolved: 0 };
    }
    countsByProject[project.key].personResolved += 1;
  }

  // ③ 对每个项目，查整个团队同期完成了多少
  const results = [];
  for (const project of Object.values(countsByProject)) {
    if (project.personResolved < MIN_PERSON_RESOLVED) continue; // 样本太少，跳过

    const teamJql = `project = "${project.key}" AND statusCategory = Done` + timeFilter;
    const teamResolved = await countIssues(teamJql);
    if (teamResolved === 0) continue;

    // ④ 算比例
    const share = project.personResolved / teamResolved;
    const sharePercent = Math.round(share * 100);
    console.log(
      `Concentration: ${project.key} ${project.personResolved}/${teamResolved} = ${sharePercent}%`
    );

    if (share >= CONCENTRATION_THRESHOLD) {
      results.push({
        projectKey: project.key,
        projectName: project.name,
        personResolved: project.personResolved,
        teamResolved: teamResolved,
        sharePercent: sharePercent,
        evidence: `${person.displayName} resolved ${project.personResolved} of ${teamResolved} items (${sharePercent}%) in ${project.name} ${periodLabel}.`,
        question: `Who else can handle ${project.name} work, and what does someone need to know to take it over?`,
      });
    }
  }

  results.sort((a, b) => b.sharePercent - a.sharePercent);
  return results;
}

// 用 JQL 搜索，自动翻页（每页最多 100 个，最多 maxPages 页）
async function searchAllIssues(jql, fields, maxPages) {
  let allIssues = [];
  let nextPageToken = undefined;

  for (let page = 0; page < maxPages; page++) {
    const body = { jql: jql, fields: fields, maxResults: 100 };
    if (nextPageToken) body.nextPageToken = nextPageToken;

    const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      console.error(`searchAllIssues failed: ${res.status} ${await res.text()}`);
      break;
    }

    const data = await res.json();
    allIssues = allIssues.concat(data.issues || []);

    if (!data.nextPageToken) break; // 没有下一页了
    nextPageToken = data.nextPageToken;
  }

  return allIssues;
}

// 只要数量、不要内容时用这个，比搜索快很多
async function countIssues(jql) {
  const res = await api.asApp().requestJira(route`/rest/api/3/search/approximate-count`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jql: jql }),
  });

  if (!res.ok) {
    console.error(`countIssues failed: ${res.status} ${await res.text()}`);
    return 0;
  }

  const data = await res.json();
  return data.count || 0;
}


// ================== Confluence 缺口（R3、R5） ==================

const STALE_DAYS = 365; // R5：超过几天没更新算过期

async function detectConfluenceGaps(person) {
  // ① 用 CQL 找出这个人参与过的页面
  const cql = `type = page AND contributor = "${person.accountId}" ORDER BY lastmodified DESC`;

  const searchRes = await api
    .asApp()
    .requestConfluence(route`/wiki/rest/api/search?cql=${cql}&limit=50`);

  if (!searchRes.ok) {
    console.error(`Confluence search failed: ${searchRes.status} ${await searchRes.text()}`);
    return [];
  }

  const data = await searchRes.json();
  const baseUrl = (data._links && data._links.base) || '';
  const results = data.results || [];
  debugLog(`Confluence: found ${results.length} pages for ${person.displayName}`);

  const pages = [];

  for (const result of results) {
    if (!result.content || !result.content.id) continue;

    const pageId = result.content.id;
    const title = result.content.title;
    const gaps = [];

    // ② R3：版本历史里，是不是只有这个人改过
    const history = await getPageVersionAuthors(pageId);
    const otherAuthors = history.authorIds.filter((id) => id !== person.accountId);

    if (history.authorIds.length > 0 && otherAuthors.length === 0) {
      gaps.push({
        rule: 'R3_SINGLE_AUTHOR',
        score: 2,
        evidence: `All ${history.versionCount} version(s) were written by ${person.displayName}. Nobody else has edited this page.`,
        question: `Who else understands "${title}", and what important knowledge is not written in it yet?`,
      });
    }

    // ③ R5：太久没更新
    const lastModified = new Date(result.lastModified);
    const daysSince = daysBetween(lastModified, new Date());

    if (daysSince > STALE_DAYS) {
      gaps.push({
        rule: 'R5_STALE',
        score: 1,
        evidence: `Last updated ${daysSince} days ago.`,
        question: `Is "${title}" still accurate? What has changed since it was last updated?`,
      });
    }

    debugLog(
      `Confluence: "${title}" versions=${history.versionCount} otherAuthors=${otherAuthors.length} daysSince=${daysSince}`
    );

    pages.push({
      title: title,
      space: result.resultGlobalContainer?.title || 'Unknown space',
      url: baseUrl + result.url,
      lastModified: result.lastModified,
      riskScore: gaps.reduce((sum, gap) => sum + gap.score, 0),
      gaps: gaps.map((gap) => ({
        rule: gap.rule,
        evidence: gap.evidence,
        question: gap.question,
      })),
    });
  }

  pages.sort((a, b) => b.riskScore - a.riskScore);
  return pages;
}

// 拿页面的版本历史，返回"有哪些不同的作者"和"一共几个版本"
async function getPageVersionAuthors(pageId) {
  const res = await api
    .asApp()
    .requestConfluence(route`/wiki/api/v2/pages/${pageId}/versions?limit=50`);

  if (!res.ok) {
    console.error(`Page versions failed for ${pageId}: ${res.status} ${await res.text()}`);
    return { authorIds: [], versionCount: 0 };
  }

  const data = await res.json();
  const versions = data.results || [];
  const authorIds = versions.map((v) => v.authorId).filter(Boolean);

  return {
    authorIds: [...new Set(authorIds)], // 去掉重复的作者
    versionCount: versions.length,
  };
}


// ================== 两层分类：风险类别 → 工作领域 ==================

// 第一层：风险类别（顺序就是显示的顺序）
const CATEGORY_DEFINITIONS = [
  { id: 'IN_PROGRESS', name: 'Work in progress', rules: ['R1_SILENT_IN_PROGRESS'] },
  { id: 'MISSING_CONTEXT', name: 'Work items missing context', rules: ['R2_MISSING_CONTEXT', 'R4_ISOLATED'] },
  { id: 'SINGLE_OWNER_DOCS', name: 'Documents only this person wrote', rules: ['R3_SINGLE_AUTHOR'] },
  { id: 'OUTDATED_DOCS', name: 'Possibly outdated documents', rules: ['R5_STALE'] },
  { id: 'KNOWLEDGE_CONCENTRATION', name: 'Knowledge concentrated in this person', rules: ['CONCENTRATION'] },
];

function buildHandoverCategories(workItems, confluencePages, knowledgeConcentration) {
  // ① 把三个来源的所有缺口，摊平成同一种格式的问题清单
  const allQuestions = [];

  for (const item of workItems) {
    for (const gap of item.gaps) {
      allQuestions.push({
        rule: gap.rule,
        area: item.project, // Jira：领域 = 项目
        ref: item.key,
        title: item.summary,
        url: null,
        riskScore: item.riskScore,
        evidence: gap.evidence,
        question: gap.question,
      });
    }
  }

  // Jira 项目名单，用来合并名字相近的 Confluence 空间
  const projectNames = [
    ...new Set([
      ...workItems.map((item) => item.project),
      ...knowledgeConcentration.map((risk) => risk.projectName),
    ]),
  ];

  for (const page of confluencePages) {
    const area = mergeAreaName(page.space, projectNames);
    for (const gap of page.gaps) {
      allQuestions.push({
        rule: gap.rule,
        area: area, // Confluence：领域 = 空间（名字相近的会合并到 Jira 项目）
        ref: null,
        title: page.title,
        url: page.url,
        riskScore: page.riskScore,
        evidence: gap.evidence,
        question: gap.question,
      });
    }
  }

  for (const risk of knowledgeConcentration) {
    allQuestions.push({
      rule: 'CONCENTRATION',
      area: risk.projectName,
      ref: risk.projectKey,
      title: risk.projectName,
      url: null,
      riskScore: 5,
      evidence: risk.evidence,
      question: risk.question,
    });
  }

  // ② 先按类别分，再在每个类别里按领域分
  const categories = CATEGORY_DEFINITIONS.map((definition) => {
    const questionsInCategory = allQuestions.filter((q) => definition.rules.includes(q.rule));

    const questionsByArea = {};
    for (const q of questionsInCategory) {
      if (!questionsByArea[q.area]) questionsByArea[q.area] = [];
      questionsByArea[q.area].push({
        ref: q.ref,
        title: q.title,
        url: q.url,
        riskScore: q.riskScore,
        evidence: q.evidence,
        question: q.question,
      });
    }

    const groups = Object.entries(questionsByArea)
      .map(([area, questions]) => ({
        area: area,
        count: questions.length,
        questions: questions.sort((a, b) => b.riskScore - a.riskScore),
      }))
      .sort((a, b) => b.count - a.count); // 问题多的领域排前面

    return {
      id: definition.id,
      name: definition.name,
      count: questionsInCategory.length,
      groups: groups,
    };
  });

  // 没有问题的类别不显示
  return categories.filter((cat) => cat.count > 0);
}


// ================== Action ②：生成 Confluence 交接页面 ==================

export async function createHandoverPages(payload) {
  const { userName, departureDate, spaceKey } = payload;
  debugLog(
    `createHandoverPages called: userName=${userName} departureDate=${departureDate} spaceKey=${spaceKey}`
  );

  // ① 找到要放页面的空间
  const spaceResult = await findHandoverSpace(spaceKey);
  if (spaceResult.error || spaceResult.needSpaceKey) return spaceResult;
  const space = spaceResult.space;
  const baseUrl = spaceResult.baseUrl;

  // ② 重新跑一次分析（不让 AI 抄数据，保证完整）
  const analysis = await runHandoverAnalysis(userName);
  if (analysis.error) return analysis;

  const daysLeft = calculateDaysLeft(departureDate);
  const generatedAt = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const shortStamp = generatedAt.slice(5, 16); // 例如 "12-11 07:58"
  const personName = analysis.person.name;

  // ③ 给每个问题编号，再按"领域 → 类别"重新整理
  const areas = groupQuestionsByArea(analysis.categories);

  try {
    // ④ 先建总页面（给老板）
    const overviewTitle =
      `Handover: ${personName}` +
      (departureDate ? ` (leaving ${departureDate})` : '') +
      ` · ${shortStamp}`;

    const overviewPage = await createConfluencePage(
      space.id,
      overviewTitle,
      buildOverviewPageBody(analysis, departureDate, daysLeft, generatedAt),
      null,
      baseUrl
    );

    // ⑤ 每个领域一个子页面（给接手的人）
    const areaPages = [];
    for (const area of areas) {
      const areaTitle = `${area.area} · ${personName} handover · ${shortStamp}`;
      const page = await createConfluencePage(
        space.id,
        areaTitle,
        buildAreaPageBody(personName, area),
        overviewPage.id,
        baseUrl
      );
      areaPages.push({ area: area.area, questionCount: area.questionCount, url: page.url });
    }

    console.log(
      `Created overview page ${overviewPage.id} and ${areaPages.length} area pages in space ${space.key}`
    );

    return {
      success: true,
      space: { key: space.key, name: space.name },
      overviewPage: { title: overviewTitle, url: overviewPage.url },
      areaPages: areaPages,
    };
  } catch (err) {
    console.error('createHandoverPages failed while creating a page');
    debugLog(`createHandoverPages failed: ${err.message}`);
    return { error: err.message };
  }
}

// 找空间：有指定 key 就用它；没有就找名字叫 Handovers 的；都没有就请用户选
async function findHandoverSpace(spaceKey) {
  const headers = { Accept: 'application/json' };

  if (spaceKey) {
    const res = await api
      .asApp()
      .requestConfluence(route`/wiki/api/v2/spaces?keys=${spaceKey}`, { headers });
    if (!res.ok) {
      return { error: `Could not look up space "${spaceKey}" (status ${res.status}).` };
    }
    const data = await res.json();
    const space = (data.results || [])[0];
    if (!space) return { error: `No Confluence space found with key "${spaceKey}".` };
    return { space: space, baseUrl: (data._links && data._links.base) || '' };
  }

  const res = await api
    .asApp()
    .requestConfluence(route`/wiki/api/v2/spaces?limit=250`, { headers });
  if (!res.ok) {
    return { error: `Could not list Confluence spaces (status ${res.status}).` };
  }
  const data = await res.json();
  const spaces = data.results || [];
  const handoverSpace = spaces.find((s) => (s.name || '').trim().toLowerCase() === 'handovers');

  if (handoverSpace) {
    console.log(`Using Handovers space: ${handoverSpace.key}`);
    return { space: handoverSpace, baseUrl: (data._links && data._links.base) || '' };
  }

  return {
    needSpaceKey: true,
    message: 'No space named "Handovers" was found. Ask the user which space to use.',
    availableSpaces: spaces.slice(0, 20).map((s) => ({ key: s.key, name: s.name })),
  };
}

// 建一个 Confluence 页面（parentId 是 null 就建在空间最上层）
async function createConfluencePage(spaceId, title, bodyHtml, parentId, baseUrl) {
  const body = {
    spaceId: spaceId,
    status: 'current',
    title: title,
    body: { representation: 'storage', value: bodyHtml },
  };
  if (parentId) body.parentId = parentId;

  const res = await api.asApp().requestConfluence(route`/wiki/api/v2/pages`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new Error(`Could not create page "${title}" (status ${res.status}): ${await res.text()}`);
  }

  const data = await res.json();
  const webui = (data._links && data._links.webui) || '';
  return { id: data.id, url: baseUrl + webui };
}

// 给问题编号，并把"类别 → 领域"翻转成"领域 → 类别"
function groupQuestionsByArea(categories) {
  let questionNumber = 0;
  const areasByName = {};

  for (const category of categories) {
    for (const group of category.groups) {
      if (!areasByName[group.area]) {
        areasByName[group.area] = { area: group.area, questionCount: 0, categories: [] };
      }
      const area = areasByName[group.area];

      const numberedQuestions = group.questions.map((q) => {
        questionNumber += 1;
        return { id: `Q${questionNumber}`, ...q };
      });

      area.categories.push({ name: category.name, questions: numberedQuestions });
      area.questionCount += numberedQuestions.length;
    }
  }

  return Object.values(areasByName).sort((a, b) => b.questionCount - a.questionCount);
}

// 总页面的内容（Confluence storage 格式，就是 HTML）
function buildOverviewPageBody(analysis, departureDate, daysLeft, generatedAt) {
  const name = escapeHtml(analysis.person.name);
  let html = '';

  html += `<p>Generated by <strong>Handover Agent</strong> on ${generatedAt}. Every question below was detected by rules on Jira and Confluence data, with evidence.</p>`;

  html += '<h2>Summary</h2><ul>';
  html += `<li><strong>Person leaving:</strong> ${name}</li>`;
  if (departureDate) {
    const daysText = daysLeft !== null ? ` (${daysLeft} days left)` : '';
    html += `<li><strong>Departure date:</strong> ${escapeHtml(departureDate)}${daysText}</li>`;
  }
  html += `<li><strong>Open work items:</strong> ${analysis.openWorkCount}</li>`;
  html += `<li><strong>Handover questions:</strong> ${analysis.totalQuestions}</li>`;
  html += '</ul>';

  html += '<h2>Questions by category</h2>';
  html += '<table><tbody><tr><th>Category</th><th>Questions</th><th>Work areas</th></tr>';
  for (const category of analysis.categories) {
    const areaText = category.groups
      .map((g) => `${escapeHtml(g.area)} (${g.count})`)
      .join(', ');
    html += `<tr><td>${escapeHtml(category.name)}</td><td>${category.count}</td><td>${areaText}</td></tr>`;
  }
  html += '</tbody></table>';

  html += '<h2>Work area pages</h2>';
  html += '<p>Each work area has its own page, so a successor only needs to read their part.</p>';
  html += '<ac:structured-macro ac:name="children" ac:schema-version="2" />';

  html += '<h2>No gaps found</h2>';
  html += `<p><strong>Work items:</strong> ${listOrNone(analysis.workItemsWithoutGaps)}</p>`;
  html += `<p><strong>Pages:</strong> ${listOrNone(analysis.pagesWithoutGaps)}</p>`;

  html += '<h2>How to answer</h2>';
  html += `<p>${name} can open Rovo, choose Handover Agent, and answer the questions by number (for example Q3). The answers are written into the work area pages.</p>`;

  return html;
}

// 每个领域子页面的内容
function buildAreaPageBody(personName, area) {
  let html = `<p>Handover questions for <strong>${escapeHtml(area.area)}</strong> from ${escapeHtml(personName)}: ${area.questionCount} question(s).</p>`;

  for (const category of area.categories) {
    html += `<h2>${escapeHtml(category.name)}</h2>`;

    for (const q of category.questions) {
      const subject = q.url
        ? `<a href="${escapeHtml(q.url)}">${escapeHtml(q.title)}</a>`
        : escapeHtml(q.ref ? `${q.ref}: ${q.title}` : q.title);

      html += `<h3>${q.id} · ${subject}</h3>`;
      html += `<p><strong>Evidence:</strong> ${escapeHtml(q.evidence)}</p>`;
      html += `<p><strong>Question:</strong> ${escapeHtml(q.question)}</p>`;
      html += '<p><strong>Answer:</strong> <em>(pending)</em></p>';
    }
  }

  return html;
}

// 把特殊符号转成 HTML 安全的写法，例如 "Processes & Standards" 里的 &
function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function listOrNone(items) {
  return items && items.length > 0 ? items.map(escapeHtml).join(', ') : 'none';
}

// 离职日期 → 还剩几天（没有日期或格式不对就返回 null）
function calculateDaysLeft(departureDate) {
  if (!departureDate) return null;
  const date = new Date(departureDate);
  if (isNaN(date.getTime())) return null;
  const MS_PER_DAY = 1000 * 60 * 60 * 24;
  return Math.ceil((date.getTime() - Date.now()) / MS_PER_DAY);
}


// ================== Action ③④：离职面谈（读取问题、记录回答） ==================

// "·" 存进 Confluence 后，有可能被转成 &middot; 或 &#183;，三种写法都要认得
const MIDDOT = '(?:·|&middot;|&#183;)';

// 用来从页面里认出每一个问题区块（就是第 5 步 buildAreaPageBody 生成的格式）
const QUESTION_BLOCK_REGEX = new RegExp(
  `<h3[^>]*>(Q\\d+)\\s*${MIDDOT}\\s*([\\s\\S]*?)</h3>\\s*` +
    `<p[^>]*><strong>Evidence:</strong>\\s*([\\s\\S]*?)</p>\\s*` +
    `<p[^>]*><strong>Question:</strong>\\s*([\\s\\S]*?)</p>\\s*` +
    `<p[^>]*><strong>Answer:</strong>\\s*([\\s\\S]*?)</p>`,
  'g'
);

// ---------- Action ③：读出还没回答的问题 ----------
export async function getHandoverQuestions(payload) {
  debugLog(`getHandoverQuestions called with userName: ${payload.userName}`);

  const handover = await loadLatestHandover(payload.userName);
  if (handover.error) return handover;

  const allQuestions = handover.pages.flatMap(parseQuestions);

  if (allQuestions.length === 0) {
    const sample = handover.pages[0] ? handover.pages[0].body.slice(0, 500) : '(no pages)';
    debugLog(`No questions parsed. Sample body: ${sample}`);
    return { error: 'Could not read any questions from the handover pages.' };
  }

  const unanswered = allQuestions.filter((q) => !q.answered);

  // 同一个任务 / 页面的问题连在一起问：
  // 先按"这个主题最早出现的编号"排，同一个主题里再按自己的编号排
  const firstNumberBySubject = {};
  for (const q of unanswered) {
    const n = questionNumber(q.id);
    if (firstNumberBySubject[q.subject] === undefined || n < firstNumberBySubject[q.subject]) {
      firstNumberBySubject[q.subject] = n;
    }
  }

  const pending = unanswered.sort(
    (a, b) =>
      firstNumberBySubject[a.subject] - firstNumberBySubject[b.subject] ||
      questionNumber(a.id) - questionNumber(b.id)
  );

  debugLog(
    `Handover "${handover.overviewTitle}": ${allQuestions.length} questions, ${pending.length} pending`
  );

  return {
    overviewTitle: handover.overviewTitle,
    totalQuestions: allQuestions.length,
    answeredCount: allQuestions.length - pending.length,
    pendingCount: pending.length,
    pendingQuestions: pending.map((q) => ({
      id: q.id,
      area: q.area,
      subject: q.subject,
      evidence: q.evidence,
      question: q.question,
    })),
  };
}

// ---------- Action ④：把一个回答写进页面 ----------
export async function recordHandoverAnswer(payload) {
  const { userName, answer } = payload;
  const questionId = normalizeQuestionId(payload.questionId);
  debugLog(`recordHandoverAnswer called: userName=${userName} questionId=${questionId}`);

  if (!questionId) {
    return { error: `"${payload.questionId}" is not a valid question id. Use a format like Q3.` };
  }
  if (!answer || !answer.trim()) {
    return { error: 'The answer is empty.' };
  }

  const handover = await loadLatestHandover(userName);
  if (handover.error) return handover;

  // ① 找出这一题在哪个子页面
  const answerRegex = buildAnswerRegex(questionId);
  const page = handover.pages.find((p) => answerRegex.test(p.body));
  if (!page) {
    return { error: `Question ${questionId} was not found in the handover pages for ${userName}.` };
  }

  // ② 把 Answer 那一行换成新的回答
  const recordedOn = new Date().toISOString().slice(0, 10);
  const newBody = page.body.replace(
    answerRegex,
    (match, before, oldAnswer, after) =>
      `${before}${escapeHtml(answer.trim())} <em>(recorded ${recordedOn})</em>${after}`
  );

  // ③ 存回 Confluence（版本号要 +1）
  const updateRes = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${page.id}`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: page.id,
      status: 'current',
      title: page.title,
      body: { representation: 'storage', value: newBody },
      version: {
        number: page.versionNumber + 1,
        message: `Answer to ${questionId} recorded by Handover Agent`,
      },
    }),
  });

  if (!updateRes.ok) {
    const text = await updateRes.text();
    console.error(`Update page failed: ${updateRes.status} ${text}`);
    return { error: `Could not save the answer (status ${updateRes.status}).` };
  }

  // ④ 重新数一下还剩几题没回答
  const remainingPending = handover.pages
    .flatMap((p) => (p.id === page.id ? parseQuestions({ ...p, body: newBody }) : parseQuestions(p)))
    .filter((q) => !q.answered).length;

  debugLog(`Recorded ${questionId} on "${page.title}". Remaining pending: ${remainingPending}`);

  return {
    success: true,
    questionId: questionId,
    area: page.area,
    pageUrl: page.url,
    remainingPending: remainingPending,
  };
}

// ---------- 共用：找到这个人最新的交接页面和它的所有子页面 ----------
async function loadLatestHandover(userName) {
  // ① 用 CQL 找标题里有这个名字的页面，最新的排前面
  const cql = `type = page AND title ~ "${userName}" ORDER BY created DESC`;
  const searchRes = await api
    .asApp()
    .requestConfluence(route`/wiki/rest/api/search?cql=${cql}&limit=50`);

  if (!searchRes.ok) {
    console.error(`Handover search failed: ${searchRes.status} ${await searchRes.text()}`);
    return { error: `Could not search for handover pages (status ${searchRes.status}).` };
  }

  const data = await searchRes.json();
  const baseUrl = (data._links && data._links.base) || '';
  const overview = (data.results || []).find(
    (r) => r.content && (r.content.title || '').startsWith(`Handover: ${userName}`)
  );

  if (!overview) {
    return { error: `No handover pages found for "${userName}". Create the handover pages first.` };
  }

  // ② 拿总页面下面的所有子页面
  const childrenRes = await api
    .asApp()
    .requestConfluence(route`/wiki/api/v2/pages/${overview.content.id}/children?limit=50`);

  if (!childrenRes.ok) {
    console.error(`Children lookup failed: ${childrenRes.status} ${await childrenRes.text()}`);
    return { error: `Could not read the handover work area pages (status ${childrenRes.status}).` };
  }

  const children = (await childrenRes.json()).results || [];

  // ③ 逐页拿内容（storage 格式）和目前的版本号
  const pages = [];
  for (const child of children) {
    const pageRes = await api
      .asApp()
      .requestConfluence(route`/wiki/api/v2/pages/${child.id}?body-format=storage`);

    if (!pageRes.ok) {
      console.error(`Page ${child.id} failed: ${pageRes.status}`);
      continue;
    }

    const page = await pageRes.json();
    pages.push({
      id: page.id,
      title: page.title,
      area: extractAreaFromTitle(page.title),
      versionNumber: page.version.number,
      body: page.body.storage.value,
      url: baseUrl + ((page._links && page._links.webui) || ''),
    });
  }

  debugLog(`Loaded handover "${overview.content.title}" with ${pages.length} work area pages`);
  return { overviewTitle: overview.content.title, pages: pages };
}

// 从页面内容里认出所有问题（也取出回答的内容，给接手人简报用）
function parseQuestions(page) {
  const questions = [];
  for (const match of page.body.matchAll(QUESTION_BLOCK_REGEX)) {
    const answered = !match[5].includes('(pending)');
    const answerText = htmlToText(match[5]);
    const recorded = answerText.match(/\(recorded (\d{4}-\d{2}-\d{2})\)/);

    questions.push({
      id: match[1],
      area: page.area,
      subject: htmlToText(match[2]),
      evidence: htmlToText(match[3]),
      question: htmlToText(match[4]),
      answered: answered,
      // 回答的原文（去掉后面的 "(recorded 日期)"）
      answer: answered
        ? answerText.replace(/\s*\(recorded \d{4}-\d{2}-\d{2}\)\s*$/, '').trim()
        : null,
      recordedOn: recorded ? recorded[1] : null,
    });
  }
  return questions;
}

// 只匹配某一题的 Answer 那一行。分成三段：前面、旧回答、结尾的 </p>
function buildAnswerRegex(questionId) {
  return new RegExp(
    `(<h3[^>]*>${questionId}\\s*${MIDDOT}[\\s\\S]*?<p[^>]*><strong>Answer:</strong>\\s*)([\\s\\S]*?)(</p>)`
  );
}

// "q3"、"Q 3"、"3" 都统一成 "Q3"
function normalizeQuestionId(id) {
  const match = String(id || '').trim().match(/^q?\s*(\d+)$/i);
  return match ? `Q${match[1]}` : null;
}

function questionNumber(id) {
  return Number(id.slice(1));
}

// 子页面标题是 "IT Support · Ada Isadora handover · 12-11 07:58"，取出最前面的领域名
function extractAreaFromTitle(title) {
  // 旧格式："Ada Isadora handover: IT Support · 时间"
  const oldFormat = title.match(/handover: (.*?) · /);
  if (oldFormat) return oldFormat[1];

  // 新格式："IT Support · Ada Isadora handover · 时间"
  const newFormat = title.match(/^(.*?) · /);
  return newFormat ? newFormat[1] : title;
}

// 去掉 HTML 标签，并把 &amp; 等转回普通符号
function htmlToText(html) {
  return String(html ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&middot;/g, '·')
    .replace(/&amp;/g, '&')
    .trim();
}

// 如果空间名以某个 Jira 项目名开头（例如 "Mobile Development" 以 "Mobile Dev" 开头），就合并成同一个领域
function mergeAreaName(spaceName, projectNames) {
  const space = (spaceName || '').toLowerCase();
  const match = projectNames.find((project) => {
    const p = (project || '').toLowerCase();
    return p.length >= 4 && p !== space && space.startsWith(p);
  });
  return match || spaceName;
}

// ================== Action ⑤：接手人简报（只读） ==================

export async function getSuccessorBriefing(payload) {
  const userName = payload.userName;
  const requestedArea = (payload.area || '').trim();
  debugLog(`getSuccessorBriefing called: userName=${userName} area=${requestedArea}`);

  const handover = await loadLatestHandover(userName);
  if (handover.error) return handover;

  // ① 每个领域的进度：已回答几题 / 一共几题
  const areaSummaries = handover.pages.map((page) => {
    const questions = parseQuestions(page);
    return {
      area: page.area,
      answered: questions.filter((q) => q.answered).length,
      total: questions.length,
    };
  });

  // ② 没说要看哪个领域 → 请用户选
  if (!requestedArea) {
    return {
      needArea: true,
      message: 'Ask the user which work area they are taking over.',
      overviewTitle: handover.overviewTitle,
      areas: areaSummaries,
    };
  }

  // ③ 找到那个领域的页面
  const page = findAreaPage(handover.pages, requestedArea);
  if (!page) {
    return {
      needArea: true,
      message: `No work area matches "${requestedArea}". Ask the user to pick one of the areas.`,
      overviewTitle: handover.overviewTitle,
      areas: areaSummaries,
    };
  }

  // ④ 分成"已经交代的"和"还不知道的"
  const questions = parseQuestions(page).sort((a, b) => questionNumber(a.id) - questionNumber(b.id));
  const handedOver = questions.filter((q) => q.answered);
  const stillUnknown = questions.filter((q) => !q.answered);

  // ⑤ 从总页面标题里取出离职日期，算出还剩几天
  const leaving = handover.overviewTitle.match(/\(leaving (\d{4}-\d{2}-\d{2})\)/);
  const departureDate = leaving ? leaving[1] : null;

  console.log(
    `Successor briefing: ${handedOver.length} answered, ${stillUnknown.length} still unknown`
  );

  return {
    overviewTitle: handover.overviewTitle,
    area: page.area,
    pageUrl: page.url,
    departureDate: departureDate,
    daysLeft: calculateDaysLeft(departureDate),
    answeredCount: handedOver.length,
    unansweredCount: stillUnknown.length,
    handedOver: handedOver.map((q) => ({
      id: q.id,
      subject: q.subject,
      question: q.question,
      answer: q.answer,
      recordedOn: q.recordedOn,
    })),
    stillUnknown: stillUnknown.map((q) => ({
      id: q.id,
      subject: q.subject,
      evidence: q.evidence,
      question: q.question,
    })),
  };
}

// 找领域页面：先找名字完全一样的（不分大小写），再找"互相包含"的（例如 "mobile" 找到 "Mobile Dev"）
function findAreaPage(pages, requestedArea) {
  const wanted = requestedArea.toLowerCase();
  const exact = pages.find((p) => p.area.toLowerCase() === wanted);
  if (exact) return exact;
  return pages.find((p) => {
    const area = p.area.toLowerCase();
    return area.includes(wanted) || wanted.includes(area);
  });
}