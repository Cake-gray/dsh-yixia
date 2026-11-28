#!/usr/bin/env node
/**
 * 生成通用中文合成语料（不含个人信息）。
 * 目的：补充领域词共现与问法多样性，不是声称"真实知识"。
 *
 *   node tools/semantic/generate.mjs --lines 500000 --out data/synthetic.txt
 */
import { createWriteStream } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..')
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, item, index, all) => {
  if (item.startsWith('--')) pairs.push([item.slice(2), all[index + 1]?.startsWith('--') ? 'true' : all[index + 1]])
  return pairs
}, []))
const LINES = Math.max(1000, Math.min(5_000_000, Number(args.lines) || 500000))
const OUT = args.out ? resolve(args.out) : join(ROOT, 'data', 'synthetic.txt')

let seed = Number(args.seed) || 20261128
function rand() { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const pick = (list) => list[Math.floor(rand() * list.length)]

const DOMAINS = {
  tech: {
    things: ['电脑', '主机', '机箱', '处理器', '显卡', '内存', '硬盘', '显示器', '屏幕', '键盘', '鼠标', '手机', '平板', '相机', '耳机', '路由器', '电源', '散热器', '固态硬盘', '机械硬盘', '笔记本', '台式机', '操作系统', '软件', '程序', '代码', '数据库'],
    attrs: ['性能', '速度', '容量', '尺寸', '价格', '功耗', '散热', '分辨率', '接口', '型号', '配置', '兼容性', '稳定性'],
    actions: ['安装', '配置', '升级', '清理', '备份', '测试', '调试', '使用', '选择', '比较', '维修', '更换'],
  },
  home: {
    things: ['冰箱', '洗衣机', '空调', '微波炉', '电饭煲', '热水器', '沙发', '床', '桌子', '椅子', '台灯', '窗帘', '垃圾桶', '收纳箱', '厨房', '客厅', '卧室', '阳台', '卫生间'],
    attrs: ['尺寸', '功率', '容量', '颜色', '材质', '价格', '噪音', '耗电', '清洁', '摆放'],
    actions: ['购买', '安装', '清洁', '移动', '维修', '使用', '收纳', '通风'],
  },
  food: {
    things: ['火锅', '面条', '米饭', '粥', '汤', '咖啡', '茶', '牛奶', '面包', '鸡蛋', '水果', '蔬菜', '肉', '鱼', '豆腐', '辣椒', '香菜', '花生', '甜点', '早餐', '午餐', '晚餐'],
    attrs: ['味道', '辣度', '温度', '口感', '营养', '热量', '价格', '新鲜度', '分量'],
    actions: ['吃', '喝', '做', '煮', '炒', '烤', '蒸', '买', '保存', '加热', '搭配'],
  },
  travel: {
    things: ['地铁', '公交', '火车', '高铁', '飞机', '自行车', '电动车', '汽车', '出租车', '车站', '机场', '酒店', '景点', '博物馆', '公园', '地图', '行李', '证件', '车票'],
    attrs: ['时间', '路线', '价格', '距离', '速度', '班次', '换乘', '座位', '天气'],
    actions: ['出发', '到达', '换乘', '预订', '乘坐', '步行', '导航', '打包', '检票'],
  },
  health: {
    things: ['睡眠', '运动', '饮食', '喝水', '跑步', '游泳', '健身', '体重', '血压', '眼睛', '颈椎', '手腕', '情绪', '压力', '感冒', '过敏', '医院', '医生'],
    attrs: ['时间', '频率', '强度', '效果', '风险', '恢复', '习惯'],
    actions: ['保持', '增加', '减少', '检查', '休息', '锻炼', '调整', '咨询'],
  },
  study: {
    things: ['单词', '语法', '阅读', '听力', '写作', '数学', '编程', '课程', '笔记', '考试', '作业', '论文', '图书馆', '老师', '同学', '练习'],
    attrs: ['难度', '进度', '方法', '时间', '效率', '成绩', '兴趣'],
    actions: ['学习', '复习', '练习', '记忆', '理解', '总结', '提问', '讨论'],
  },
  work: {
    things: ['会议', '项目', '任务', '文档', '邮件', '报告', '预算', '计划', '进度', '需求', '测试', '上线', '团队', '客户', '同事', '老板'],
    attrs: ['优先级', '截止时间', '成本', '质量', '风险', '目标', '结果'],
    actions: ['安排', '沟通', '提交', '评审', '修改', '跟进', '汇报', '拆分'],
  },
  nature: {
    things: ['天气', '晴天', '雨天', '雪', '风', '温度', '夏天', '冬天', '春天', '秋天', '公园', '山', '湖', '海', '树', '花', '星星', '月亮'],
    attrs: ['温度', '湿度', '风力', '季节', '颜色', '景色'],
    actions: ['散步', '观察', '拍照', '避雨', '保暖', '乘凉'],
  },
}
const PLACES = ['家里', '公司', '学校', '图书馆', '公园', '超市', '医院', '车站', '机场', '路上', '厨房', '客厅', '卧室', '办公室', '网上']
const PEOPLE = ['家人', '朋友', '同事', '同学', '老师', '医生', '店员', '邻居', '孩子', '老人', '自己']
const QUESTION = ['是什么', '有什么用', '怎么用', '怎么选', '多少钱', '多大', '多久', '在哪里', '为什么', '有什么区别', '有什么注意', '怎么保养', '怎么解决']
const CONNECT = ['因为', '所以', '但是', '如果', '虽然', '而且', '或者', '然后', '因此', '不过']

function sentence() {
  const d = pick(Object.values(DOMAINS))
  const a = pick(d.things), b = pick(d.things), c = pick(d.attrs), action = pick(d.actions)
  const t = [
    `${a}是一种常见的${pick(['东西', '设备', '物品', '工具', '选择'])}。`,
    `${a}的${c}会影响${pick(['使用体验', '效果', '价格', '选择', '寿命'])}。`,
    `想了解${a}的${c}，可以先看${b}和${pick(d.attrs)}。`,
    `${action}${a}之前，要先确认${b}是否合适。`,
    `问${a}${pick(QUESTION)}，通常要看它的${c}和${pick(d.attrs)}。`,
    `${a}和${b}经常一起使用，${pick(CONNECT)}要注意${c}。`,
    `在${pick(PLACES)}${action}${a}时，${pick(['先准备材料', '注意安全', '留出时间', '检查状态', '按说明操作'])}。`,
    `${pick(PEOPLE)}可能会问${a}${pick(QUESTION)}。`,
    `如果${a}的${c}不合适，可以${pick(['换一个', '调整设置', '咨询别人', '看说明书', '比较一下'])}${b}。`,
    `${a}的${c}越高，${pick(['价格通常越贵', '使用效果可能越好', '需要更多空间', '维护成本越高', '越要注意散热'])}。`,
    `${a}、${b}、${c}是${pick(['同一个话题', '相关概念', '常见组合', '不同方面'])}。`,
    `先${action}${a}，再${action}${b}，最后检查${c}。`,
    `关于${a}，常见的说法是${pick(['看需求', '看预算', '看使用场景', '看个人习惯', '看实际情况'])}。`,
    `${a}不是越贵越好，${c}和${pick(d.attrs)}都要考虑。`,
    `把${a}和${b}放在一起比较，主要看${c}、${pick(d.attrs)}和${pick(d.attrs)}。`,
  ]
  return pick(t)
}

const out = createWriteStream(OUT, { encoding: 'utf8' })
for (let i = 0; i < LINES; i += 1) {
  out.write(sentence() + '\n')
}
out.end()
out.on('finish', () => console.log(JSON.stringify({ out: OUT, lines: LINES })))
