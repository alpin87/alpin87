import { mkdir, readFile, writeFile } from "node:fs/promises";

const here = new URL("./", import.meta.url);
const { username } = JSON.parse(await readFile(new URL("config.json", here), "utf8"));
const token = process.env.GITHUB_TOKEN;

if (!token) {
  console.log("GITHUB_TOKEN이 없어 데이터를 받지 않았습니다. 카드는 샘플 데이터로 그려집니다.");
  process.exit(0);
}

async function gql(query, variables) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "profile-cards" },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(`GitHub API ${res.status}: ${JSON.stringify(json.errors ?? json)}`);
  return json.data;
}

// 검색에 is:public을 붙여 어떤 토큰으로 실행해도 공개 활동만 센다.
const base = await gql(
  `query($login: String!, $prs: String!, $issues: String!) {
    user(login: $login) {
      createdAt
      followers { totalCount }
      contributionsCollection {
        contributionCalendar {
          totalContributions
          weeks { contributionDays { date contributionCount contributionLevel } }
        }
      }
    }
    prs: search(query: $prs, type: ISSUE) { issueCount }
    issues: search(query: $issues, type: ISSUE) { issueCount }
  }`,
  {
    login: username,
    prs: `author:${username} type:pr is:public`,
    issues: `author:${username} type:issue is:public`,
  },
);

const repos = [];
for (let after = null, more = true; more; ) {
  const { user } = await gql(
    `query($login: String!, $after: String) {
      user(login: $login) {
        repositories(first: 100, after: $after, ownerAffiliations: OWNER, privacy: PUBLIC) {
          pageInfo { hasNextPage endCursor }
          nodes {
            isFork
            stargazerCount
            languages(first: 20, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name color } } }
          }
        }
      }
    }`,
    { login: username, after },
  );
  repos.push(...user.repositories.nodes);
  ({ hasNextPage: more, endCursor: after } = user.repositories.pageInfo);
}

// contributionsCollection은 한 번에 1년까지만 조회할 수 있다.
let commits = 0;
const now = new Date();
for (let y = new Date(base.user.createdAt).getUTCFullYear(); y <= now.getUTCFullYear(); y++) {
  const to = new Date(Math.min(Date.UTC(y + 1, 0, 1) - 1000, now));
  const { user } = await gql(
    `query($login: String!, $from: DateTime!, $to: DateTime!) {
      user(login: $login) { contributionsCollection(from: $from, to: $to) { totalCommitContributions } }
    }`,
    { login: username, from: new Date(Date.UTC(y, 0, 1)).toISOString(), to: to.toISOString() },
  );
  commits += user.contributionsCollection.totalCommitContributions;
}

const own = repos.filter(r => !r.isFork);
const languages = {};
for (const { size, node } of own.flatMap(r => r.languages.edges)) {
  languages[node.name] ??= { name: node.name, color: node.color, size: 0 };
  languages[node.name].size += size;
}

const calendar = base.user.contributionsCollection.contributionCalendar;
const LEVEL = { NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4 };
await mkdir(new URL("data/", here), { recursive: true });
await writeFile(
  new URL("data/github.json", here),
  JSON.stringify(
    {
      commits,
      prs: base.prs.issueCount,
      issues: base.issues.issueCount,
      stars: own.reduce((sum, r) => sum + r.stargazerCount, 0),
      repos: repos.length,
      followers: base.user.followers.totalCount,
      languages: Object.values(languages).sort((a, b) => b.size - a.size),
      total: calendar.totalContributions,
      weeks: calendar.weeks.map(w =>
        w.contributionDays.map(d => ({ date: d.date, count: d.contributionCount, level: LEVEL[d.contributionLevel] })),
      ),
    },
    null,
    2,
  ),
);
console.log(`profile/data/github.json 저장: 커밋 ${commits}, PR ${base.prs.issueCount}, 기여 ${calendar.totalContributions}`);
