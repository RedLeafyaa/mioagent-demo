// Built-in cases. Must stay in sync with CONTRACTS.md section 3 and
// dsh-standalone/tests/cases.json (owned by agent E).
export const CASES = Object.freeze([
  {
    id: 'macau-avengers5',
    title: '澳门《复仇者联盟5》电影票',
    icon: '🎬',
    prompt: '帮我看看澳门境外还有没有看复仇者联盟5的票',
    note: '仅查询澳门影院排片与余票信息，不执行下单、支付或购票操作。',
  },
  {
    id: 'hk-kids-dining',
    title: '香港亲子餐厅',
    icon: '🍽️',
    prompt: '帮我看看可以预定的香港的亲子餐厅',
    note: '查询可预订信息；任何预订动作需经审批。',
  },
  {
    id: 'ny-marriott-xmas',
    title: '纽约万豪圣诞房态',
    icon: '🏨',
    prompt: '帮我看看纽约万豪酒店在圣诞节当天还有没有房间,价格怎么样',
    note: '入住日锚定 2026-12-25，退房 2026-12-26；仅查询房态与价格。',
  },
]);

export const CASE_IDS = Object.freeze(CASES.map((item) => item.id));

export function getCase(caseId) {
  return CASES.find((item) => item.id === caseId) || null;
}

export function casesResponse() {
  return { cases: CASES.map((item) => ({ ...item })) };
}
