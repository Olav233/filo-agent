// The greeting above the composer on an empty chat: one line chosen by time of day and kind of day
// (workday, weekend, public holiday, makeup workday, the workday before a holiday, a holiday's last day).
// A line stays the same for a whole time slot and moves on each day, so reopening the app does not flicker.

const WORKDAY = [
  { from: 6, to: 10, lines: ["早，今天先摸哪条鱼？", "咖啡你喝，活儿我干", "开工啦，先甩一件给我", "还没清醒？我先顶上", "Ciallo～开工啦★"] },
  { from: 10, to: 12, lines: ["离饭点不远了，冲一件？", "有什么想甩给我的？", "会开完了？该我上场了", "你假装忙，我真忙", "嗨嗨～有活快派"] },
  { from: 12, to: 14, lines: ["吃饱了？活儿先放我这", "午休摸鱼，合理合法", "你睡你的，我盯着", "饭后犯困，我还清醒", "摸了摸了～有事喊我"] },
  { from: 14, to: 17, lines: ["Ciallo～下午也要元气满满", "下午犯困？难题交给我", "今天想偷懒哪一件？", "摸鱼不慌，进度有我", "说吧，这次又是什么难题？"] },
  { from: 17, to: 19, lines: ["还差什么，冲一把就下班", "下班前最后一件，交给我", "收尾的活我来，你收拾包", "今天的锅，我来背", "下班倒计时！★"] },
  { from: 19, to: 23, lines: ["晚上好呀～今天辛苦啦", "加班？那我陪你", "今天的活，留点给明天", "晚上的灵感，先记给我", "偷偷卷一下？我不说"] },
  { from: 23, to: 6, lines: ["这么晚还在忙？我陪你", "夜猫子集合～(・ω・)", "搞定这件就睡，好吗？", "熬夜伤身，活儿给我", "夜深了，长话短说"] },
];

const WEEKEND = [
  { from: 6, to: 12, lines: ["周末还早起？你是卷王吧", "周末快乐～今天不聊 KPI", "Ciallo～周末也来看我啦", "周末加班？那我速战速决", "睡到自然醒了吗？"] },
  { from: 12, to: 18, lines: ["周末下午，适合摸鱼", "有私活？我悄悄帮你", "奶茶到了吗？顺便聊点啥", "周末的事，周末的我来", "今天不上班，随便问★"] },
  { from: 18, to: 23, lines: ["周末余额不足？先充点快乐", "周末夜，聊点轻松的", "想学点新东西？我在", "别想周一，先想今晚", "玩得开心吗？"] },
  { from: 23, to: 6, lines: ["周末熬夜，理直气壮", "夜猫子周末限定～", "还不睡？明天也能睡懒觉", "深夜灵感，记给我", "晚安前，再聊会儿？"] },
];

const HOLIDAY = {
  元旦: ["新年快乐！今年也请多指教", "新的一年，从摸鱼开始", "Ciallo～新年第一单交给我", "新年计划写好了吗？我帮你", "假期愉快，活儿先放一放"],
  春节: ["过年好！今年也一起摸鱼", "新春快乐～红包抢到没？", "亲戚问工作？我帮你想说辞", "年夜饭吃饱了吗？", "放假就该躺平，有事喊我"],
  清明: ["清明假期，出去走走吧", "春光正好，少看点屏幕", "踏青回来了？聊点轻松的", "假期安心，工作先放下", "小长假愉快，有事喊我"],
  劳动节: ["劳动节快乐，今天不劳动", "劳动节就该让我劳动", "Ciallo～五一假期愉快", "人从众了吗？在家也不错", "出去玩，攻略我来查"],
  端午: ["端午安康～", "粽子吃甜的还是咸的？", "你划龙舟，我替你划水", "吃完粽子，有事吗？", "小长假愉快，好好休息"],
  中秋: ["中秋快乐，月饼吃了吗？", "月圆人团圆，活儿先放放", "五仁月饼，你站哪边？", "Ciallo～中秋快乐★", "赏月去吧，有事喊我"],
  国庆: ["国庆快乐！七天乐开始了", "假期余额充足，尽情摸鱼", "堵在路上了？陪你聊会儿", "景点人好多？在家也不错", "出去玩，行程我来排"],
  默认: ["假期愉快，今天不聊工作", "放假啦～有事喊我", "好好休息，活儿先放放", "Ciallo～假期快乐", "想出去玩？攻略我来查"],
};

const MAKEUP = ["调休补班，辛苦了", "周末上班？我陪你熬", "补班日，摸鱼请低调", "今天的班，是借来的假期", "补完这天，就放假啦"];
const PRE_HOLIDAY = ["明天放假，今天随便摸", "人在工位，心已在路上", "节前最后一天，稳住别浪", "Ciallo～明天就放假啦", "收尾的活给我，你准备开溜"];
const HOLIDAY_LAST_DAY = ["假期余额告急", "明天上班？今天先别想", "最后一天，好好躺平", "收心慢慢来，我帮你列清单", "假期最后一天，玩个尽兴"];

/** Every line by group, for tests and for reviewing the copy. */
export const GREETINGS = { WORKDAY, WEEKEND, HOLIDAY, MAKEUP, PRE_HOLIDAY, HOLIDAY_LAST_DAY };

/**
 * Public holidays and makeup workdays (调休上班). Update every year from the State Council General Office notice,
 * usually published in November. 2027: 国办发明电〔2026〕10号, published 2026-11-05.
 */
export const CALENDAR = {
  holidays: [
    { name: "元旦", from: "2027-01-01", to: "2027-01-03" },
    { name: "春节", from: "2027-02-05", to: "2027-02-13" },
    { name: "清明", from: "2027-04-03", to: "2027-04-05" },
    { name: "劳动节", from: "2027-05-01", to: "2027-05-05" },
    { name: "端午", from: "2027-06-09", to: "2027-06-09" },
    { name: "中秋", from: "2027-09-15", to: "2027-09-15" },
    { name: "国庆", from: "2027-10-01", to: "2027-10-07" },
  ],
  makeupWorkdays: ["2027-01-31", "2027-02-14", "2027-05-08", "2027-09-26", "2027-10-09"],
};

const DAY_MS = 86_400_000;
// A day starts at 06:00, so 01:00 still belongs to the evening before (a holiday's last night stays a holiday).
const DAY_START_HOUR = 6;

/** The greeting for `now`, in the device's local time. */
export function pickGreeting(now = new Date(), calendar = CALENDAR) {
  const start = new Date(now.getTime() - DAY_START_HOUR * 3_600_000);
  const day = Math.floor(Date.UTC(start.getFullYear(), start.getMonth(), start.getDate()) / DAY_MS);
  const hour = now.getHours();
  const holidays = holidayNames(calendar);
  const makeup = new Set(calendar.makeupWorkdays);
  const isWorkday = d => makeup.has(isoDate(d)) || (!holidays.has(isoDate(d)) && !isWeekend(d));
  const holiday = holidays.get(isoDate(day));
  const pick = (lines, slot) => lines[(day + slot) % lines.length];

  if (holiday) {
    const slot = slotOf(WEEKEND, hour);
    // One-day holidays keep their own lines; the last day of a longer break gets the back-to-work ones.
    const lastDay = holidays.has(isoDate(day - 1)) && isWorkday(day + 1);
    return pick(lastDay ? HOLIDAY_LAST_DAY : HOLIDAY[holiday] ?? HOLIDAY.默认, slot);
  }
  if (isWorkday(day) && holidays.has(isoDate(day + 1))) return pick(PRE_HOLIDAY, slotOf(WORKDAY, hour));
  if (makeup.has(isoDate(day))) return pick(MAKEUP, slotOf(WORKDAY, hour));
  const slots = isWeekend(day) ? WEEKEND : WORKDAY;
  const slot = slotOf(slots, hour);
  return pick(slots[slot].lines, slot);
}

function holidayNames(calendar) {
  const names = new Map();
  for (const { name, from, to } of calendar.holidays) {
    for (let d = dayNumber(from); d <= dayNumber(to); d++) names.set(isoDate(d), name);
  }
  return names;
}

function slotOf(slots, hour) {
  return slots.findIndex(s => (s.from < s.to ? hour >= s.from && hour < s.to : hour >= s.from || hour < s.to));
}

const dayNumber = iso => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;
const isoDate = day => new Date(day * DAY_MS).toISOString().slice(0, 10);
const isWeekend = day => [0, 6].includes(new Date(day * DAY_MS).getUTCDay());

export function pickEnglishGreeting(now = new Date()) {
  const lines = [
    ["Still up? What are we working on?", "A quiet moment to build something."],
    ["Good morning. What shall we work on?", "Coffee ready? Let's get started."],
    ["What's on the agenda this afternoon?", "What would you like to build today?"],
    ["Good evening. What's next?", "One more idea before we call it a day?"],
  ];
  return lines[Math.floor(now.getHours() / 6)][now.getDate() % 2];
}
