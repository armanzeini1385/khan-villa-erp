import { hashPassword } from './auth.mjs';
import { createCommissionsForContract, payCommission } from './finance.mjs';

export const PIPELINE_STAGES = [
  { key: 'new', title: 'نیازسنجی', position: 1, kind: 'open' },
  { key: 'contacted', title: 'تماس اولیه', position: 2, kind: 'open' },
  { key: 'qualified', title: 'تکمیل نیازها', position: 3, kind: 'open' },
  { key: 'proposal', title: 'ارائهٔ پیشنهاد', position: 4, kind: 'open' },
  { key: 'visit_scheduled', title: 'زمان‌بندی بازدید', position: 5, kind: 'open' },
  { key: 'visited', title: 'بازدید انجام‌شده', position: 6, kind: 'open' },
  { key: 'negotiation', title: 'مذاکره', position: 7, kind: 'open' },
  { key: 'preliminary', title: 'توافق اولیه', position: 8, kind: 'open' },
  { key: 'contract', title: 'تنظیم قرارداد', position: 9, kind: 'open' },
  { key: 'won', title: 'قرارداد نهایی', position: 10, kind: 'won' },
  { key: 'lost', title: 'از دست‌رفته', position: 11, kind: 'lost' },
];

const REGIONS = ['ساحل جنوبی', 'نخلستان', 'بندر قدیم', 'تپه‌های سبز', 'بلوار دریا'];
const PROPERTY_TYPES = ['آپارتمان', 'ویلا', 'زمین', 'مغازه', 'دفتر کار'];
const FEATURES = ['پارکینگ', 'آسانسور', 'انباری', 'ویو دریا', 'حیاط', 'بازسازی‌شده', 'استخر', 'لابی'];
const CUSTOMER_NAMES = [
  'آرشام دهقانی', 'نیلوفر شفیعی', 'بهرام کشاورز', 'مهسا رحیمی', 'کیوان ابراهیمی',
  'سمانه یوسفی', 'پویا صادقی', 'غزل محمودی', 'فرهاد عزیزی', 'شیرین بهادری',
  'آرمین ملکی', 'الناز قنبری', 'رامین سلیمانی', 'هستی افشار', 'وحید نوروزی',
  'تینا جعفری', 'بابک زارعی', 'سحر بذرافکن', 'مسعود تنگستانی', 'پریناز لطفی',
  'حامد رستگار', 'کیمیا فرهادی', 'نوید بهرامی', 'آتوسا شریعتی', 'یوسف حیدری',
  'سارینا عباسی', 'محسن درویش', 'مینا پورعلی', 'داریوش خسروی', 'رها نیک‌پور',
  'سپهر طاهری', 'آیدا مقدم', 'پیمان شایگان', 'لیلا گلستانی', 'کامبیز اسدی',
  'ترانه پناهی', 'فرزاد برومند', 'نازنین صبوری', 'هومن راد', 'مونا زند',
];
const COMPANIES = {
  4: 'گروه سرمایه‌گذاری دریای نخل (نمایشی)',
  9: 'شرکت ساختمانی آفتاب جنوب (نمایشی)',
  14: 'مجموعهٔ هتل‌های ساحل مروارید (نمایشی)',
  19: 'بازرگانی بندر آرام (نمایشی)',
  24: 'دفتر معماری خانهٔ سبز (نمایشی)',
  29: 'شرکت خدمات دریایی موج نو (نمایشی)',
  34: 'هلدینگ توسعهٔ ریشهر (نمایشی)',
  39: 'صندوق سرمایه‌گذاری املاک جنوب (نمایشی)',
};
const LOSS_REASONS = ['اختلاف قیمت با مالک', 'انصراف خریدار', 'عدم توافق شرایط پرداخت', 'انتخاب فایل جایگزین'];

const DAY = 86400000;
const HOUR = 3600000;

function iso(d) {
  return new Date(d).toISOString();
}
function addDays(date, days) {
  return new Date(date.getTime() + days * DAY);
}
function addMinutes(date, minutes) {
  return new Date(date.getTime() + minutes * 60000);
}
function shortDate(d) {
  return new Date(d).toISOString().slice(0, 10);
}

export function seedDatabase(db) {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayAt = (offsetDays, hour = 10, minute = 0) => {
    const d = new Date(todayStart);
    d.setDate(d.getDate() + offsetDays);
    d.setHours(hour, minute, 0, 0);
    return d;
  };

  const insert = (sql, ...params) => Number(db.prepare(sql).run(...params).lastInsertRowid);

  // تنظیمات و قواعد
  const settings = [
    ['demo.mode', '1', 'محیط نمایشی همیشه فعال است'],
    ['demo.seed_version', '2026.12.17', 'نسخهٔ مجموعهٔ دادهٔ ساختگی'],
    ['commission.sale_bps', '50', 'نرخ نمایشی کمیسیون فروش: نیم درصد مبلغ قرارداد'],
    ['commission.rent_bps', '5000', 'نرخ نمایشی کمیسیون اجاره: نیم ماه اجاره'],
    ['commission.split', '{"advisor":60,"supervisor":25,"contract_manager":15}', 'تقسیم نمایشی کمیسیون میان مشاور، سرپرست و مسئول قرارداد'],
    ['business.timezone', 'Asia/Tehran', 'منطقهٔ زمانی نمایشی'],
  ];
  for (const s of settings) insert('INSERT INTO app_settings (key, value, description) VALUES (?, ?, ?)', ...s);
  insert(
    `INSERT INTO matching_rules (version, name, weights, budget_lower_pct, budget_upper_pct, is_active, created_at)
     VALUES ('v1-2026.12', 'قواعد پیش‌فرض تطبیق نمایشی', ?, 10, 10, 1, ?)`,
    JSON.stringify({ deal: 25, region: 20, budget: 30, type: 15, bedrooms: 5, area: 10, features: 10 }), iso(now),
  );
  for (const s of PIPELINE_STAGES) {
    insert('INSERT INTO pipeline_stages (key, title, position, kind, active) VALUES (?, ?, ?, ?, 1)', s.key, s.title, s.position, s.kind);
  }

  // واحدها
  const units = [
    [1, 'تیم فروش مرکز', 'sales'],
    [2, 'تیم فروش ساحل', 'sales'],
    [3, 'واحد مالی و قراردادها', 'finance'],
    [4, 'ستاد مدیریت', 'HQ'],
  ];
  for (const u of units) insert('INSERT INTO units (id, name, kind) VALUES (?, ?, ?)', ...u);

  // کارکنان
  const passwordHash = hashPassword('demo1234');
  const staffDefs = [
    { key: 'admin', code: 'DEMO-STAFF-001', username: 'admin', full_name: 'سارا مهدوی', role: 'system_admin', title: 'مدیر سامانه', unit: 4, supervisor: null },
    { key: 'manager', code: 'DEMO-STAFF-002', username: 'manager', full_name: 'آقای کاظمی', role: 'executive_manager', title: 'مدیر مجموعه', unit: 4, supervisor: null },
    { key: 'sales.manager', code: 'DEMO-STAFF-003', username: 'sales.manager', full_name: 'مهدی رستمی', role: 'sales_manager', title: 'مدیر فروش', unit: 4, supervisor: null },
    { key: 'finance.manager', code: 'DEMO-STAFF-004', username: 'finance.manager', full_name: 'الهام کاظمی', role: 'finance_manager', title: 'مدیر مالی', unit: 3, supervisor: null },
    { key: 'contract.manager', code: 'DEMO-STAFF-005', username: 'contract.manager', full_name: 'پریسا نعمتی', role: 'contract_manager', title: 'مسئول قراردادها', unit: 3, supervisor: null },
    { key: 'accountant', code: 'DEMO-STAFF-006', username: 'accountant', full_name: 'حسین مرادی', role: 'accountant', title: 'حسابدار', unit: 3, supervisor: null },
    { key: 'team.central', code: 'DEMO-STAFF-007', username: 'team.central', full_name: 'نرگس توکلی', role: 'supervisor', title: 'سرپرست تیم فروش مرکز', unit: 1, supervisor: null },
    { key: 'advisor.central1', code: 'DEMO-STAFF-008', username: 'advisor.central1', full_name: 'علی رضایی', role: 'advisor', title: 'مشاور املاک', unit: 1, supervisor: 'team.central' },
    { key: 'advisor.central2', code: 'DEMO-STAFF-009', username: 'advisor.central2', full_name: 'مریم احمدی', role: 'advisor', title: 'مشاور املاک', unit: 1, supervisor: 'team.central' },
    { key: 'advisor.central3', code: 'DEMO-STAFF-010', username: 'advisor.central3', full_name: 'امیر حسینی', role: 'advisor', title: 'مشاور املاک', unit: 1, supervisor: 'team.central' },
    { key: 'advisor.central4', code: 'DEMO-STAFF-011', username: 'advisor.central4', full_name: 'زهرا کریمی', role: 'advisor', title: 'مشاور املاک', unit: 1, supervisor: 'team.central' },
    { key: 'team.coast', code: 'DEMO-STAFF-012', username: 'team.coast', full_name: 'کامران فتحی', role: 'supervisor', title: 'سرپرست تیم فروش ساحل', unit: 2, supervisor: null },
    { key: 'advisor.coast1', code: 'DEMO-STAFF-013', username: 'advisor.coast1', full_name: 'نگار موسوی', role: 'advisor', title: 'مشاور املاک', unit: 2, supervisor: 'team.coast' },
    { key: 'advisor.coast2', code: 'DEMO-STAFF-014', username: 'advisor.coast2', full_name: 'سعید قاسمی', role: 'advisor', title: 'مشاور املاک', unit: 2, supervisor: 'team.coast' },
    { key: 'advisor.coast3', code: 'DEMO-STAFF-015', username: 'advisor.coast3', full_name: 'فاطمه شریفی', role: 'advisor', title: 'مشاور املاک', unit: 2, supervisor: 'team.coast' },
    { key: 'advisor.coast4', code: 'DEMO-STAFF-016', username: 'advisor.coast4', full_name: 'یاسر عبدی', role: 'advisor', title: 'مشاور املاک', unit: 2, supervisor: 'team.coast' },
  ];
  const staff = {};
  let idx = 0;
  for (const s of staffDefs) {
    idx += 1;
    const id = insert(
      `INSERT INTO staff (code, username, password_hash, full_name, role, title, unit_id, supervisor_id, phone, email, hire_date, is_active, employment_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', ?)`,
      s.code, s.username, passwordHash, s.full_name, s.role, s.title, s.unit,
      s.supervisor ? staff[s.supervisor] : null,
      `DEMO-0912-${String(1000 + idx).padStart(4, '0')}`,
      `demo.${String(idx).padStart(2, '0')}@khanvilla.example`,
      shortDate(addDays(now, -(420 - idx * 17))), iso(addDays(now, -(450 - idx * 15))),
    );
    staff[s.key] = id;
  }
  const advisorKeys = [
    'advisor.central1', 'advisor.central2', 'advisor.central3', 'advisor.central4',
    'advisor.coast1', 'advisor.coast2', 'advisor.coast3', 'advisor.coast4',
  ];
  const advisorIds = advisorKeys.map((k) => staff[k]);

  // مشتریان
  const wonRequest = ['buy', 'buy', 'buy', 'buy', 'buy', 'rent', 'rent', 'rent'];
  const reqPattern = ['buy', 'rent', 'buy', 'buy', 'rent', 'buy', 'rent', 'buy', 'buy', 'rent'];
  const requestTypeFor = (i) => (i < 8 ? wonRequest[i] : reqPattern[i % 10]);
  const buyMaxToman = [4.2, 6.8, 9.5, 12.8, 18.5, 24, 7.4, 10.8, 15.2, 21.5];
  const rentDepositToman = [350, 600, 850, 1200, 1500];
  const rentMonthlyToman = [22, 35, 48, 65, 80];
  const stageFor = (i) => {
    if (i < 8) return 'won';
    if (i < 14) return 'lost';
    if (i < 17) return 'new';
    if (i < 21) return 'contacted';
    if (i < 25) return 'qualified';
    if (i < 29) return 'proposal';
    if (i < 32) return 'visit_scheduled';
    if (i < 34) return 'visited';
    if (i < 37) return 'negotiation';
    if (i < 39) return 'preliminary';
    return 'contract';
  };

  const customers = [];
  for (let i = 0; i < 40; i += 1) {
    const request_type = requestTypeFor(i);
    let property_type = PROPERTY_TYPES[i % PROPERTY_TYPES.length];
    if (request_type === 'rent' && property_type === 'زمین') property_type = 'آپارتمان';
    const stage = stageFor(i);
    const status = stage === 'won' ? 'won' : stage === 'lost' ? 'lost' : 'active';
    const regionA = REGIONS[i % REGIONS.length];
    const regionB = REGIONS[(i + 2) % REGIONS.length];
    const owner = advisorIds[i % advisorIds.length];
    const maxT = buyMaxToman[i % buyMaxToman.length];
    const minT = Math.round(maxT * (0.76 + (i % 3) * 0.04) * 10) / 10;
    const depT = rentDepositToman[i % 5];
    const rentT = rentMonthlyToman[i % 5];
    const minArea = 65 + (i % 6) * 15;
    const maxArea = minArea + 55 + (i % 3) * 25;
    const bedrooms = property_type === 'زمین' ? null : 1 + (i % 4);
    const features = [FEATURES[i % 4], FEATURES[4 + (i % 4)]];
    const tags = [];
    if (stage !== 'won' && stage !== 'lost' && i % 4 === 0) tags.push('پیگیری فوری');
    if (request_type === 'buy' && maxT >= 18) tags.push('بودجهٔ ویژه');
    if (stage === 'won') tags.push('مشتری تبدیل‌شده');
    if (stage === 'lost') tags.push('نیاز به بازاریابی مجدد');
    if (!tags.length) tags.push('در حال پیگیری');
    const createdAt = addDays(now, -(4 + ((i * 7) % 78)));
    const lastContact = addDays(now, -(1 + (i % 9)));
    const nextFollowup = stage === 'won' || stage === 'lost'
      ? null
      : i % 4 === 0 ? addDays(now, -((i % 3) + 1)) : addDays(now, 1 + (i % 6));
    const id = insert(
      `INSERT INTO customers (code, full_name, company, customer_type, phone, national_id, request_type, property_type,
        budget_min_irr, budget_max_irr, deposit_budget_irr, rent_budget_irr, min_area, max_area, bedrooms,
        preferred_regions, features, stage, status, owner_staff_id, source, tags, notes, last_contact_at, next_followup_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `DEMO-CUS-${String(i + 1).padStart(4, '0')}`,
      CUSTOMER_NAMES[i],
      COMPANIES[i] || null,
      COMPANIES[i] ? 'company' : 'person',
      `DEMO-PHONE-${String(2000 + i).padStart(4, '0')}`,
      `DEMO-ID-${String(7000000 + i).padStart(8, '0')}`,
      request_type,
      property_type,
      request_type === 'buy' ? Math.round(minT * 10_000_000_000) : null,
      request_type === 'buy' ? Math.round(maxT * 10_000_000_000) : null,
      request_type === 'rent' ? depT * 10_000_000 : null,
      request_type === 'rent' ? rentT * 10_000_000 : null,
      minArea,
      maxArea,
      bedrooms,
      JSON.stringify([regionA, regionB]),
      JSON.stringify(features),
      stage,
      status,
      owner,
      ['وب‌سایت نمایشی', 'معرفی مشتری', 'شبکه‌های اجتماعی', 'تماس ورودی'][i % 4],
      JSON.stringify(tags),
      `پروندهٔ کاملاً نمایشی و ساختگی. نیاز اصلی: ${request_type === 'buy' ? 'خرید' : 'اجاره'} ${property_type} در ${regionA}.`,
      iso(lastContact),
      nextFollowup ? iso(nextFollowup) : null,
      iso(createdAt),
      iso(lastContact),
    );

    // تاریخچهٔ مرحله
    if (stage !== 'new') {
      const prev = stage === 'won' || stage === 'lost' ? 'negotiation' : PIPELINE_STAGES[Math.max(0, PIPELINE_STAGES.findIndex((p) => p.key === stage) - 1)].key;
      insert('INSERT INTO stage_history (customer_id, from_stage, to_stage, changed_by, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        id, null, prev, owner, 'ثبت اولیهٔ مسیر نمایشی', iso(addDays(createdAt, 2)));
      insert('INSERT INTO stage_history (customer_id, from_stage, to_stage, changed_by, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        id, prev, stage, owner, 'به‌روزرسانی مرحله در دادهٔ ساختگی', iso(addDays(now, -(1 + (i % 10)))));
    } else {
      insert('INSERT INTO stage_history (customer_id, from_stage, to_stage, changed_by, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        id, null, 'new', owner, 'ثبت سرنخ جدید', iso(createdAt));
    }
    customers.push({ id, request_type, property_type, owner, stage, status, region: regionA, min_area: minArea, max_area: maxArea, bedrooms, budget_max: request_type === 'buy' ? Math.round(maxT * 10_000_000_000) : depT * 10_000_000 });
  }

  // فایل‌های ملکی
  const propDeal = (i) => {
    if (i < 5) return 'sale';
    if (i < 8) return 'rent';
    if (i < 13) return 'sale';
    if (i < 23) return 'rent';
    if (i < 26) return 'sale';
    return 'rent';
  };
  const properties = [];
  for (let i = 0; i < 28; i += 1) {
    const c = i < 8 ? customers[i] : null;
    const deal_type = c ? (i < 5 ? 'sale' : 'rent') : propDeal(i);
    let property_type = c ? c.property_type : PROPERTY_TYPES[i % PROPERTY_TYPES.length];
    if (deal_type === 'rent' && property_type === 'زمین') property_type = 'آپارتمان';
    const region = c ? c.region : REGIONS[(i * 2) % REGIONS.length];
    const minArea = 70 + (i % 7) * 18;
    const area = minArea + 20 + (i % 4) * 15;
    const bedrooms = property_type === 'زمین' ? null : 1 + (i % 4);
    const price_irr = deal_type === 'sale' ? Math.round([4.6, 6.4, 8.9, 11.8, 17.2, 23.4, 7.1, 10.1, 14.6, 19.8][i % 10] * 10_000_000_000) : null;
    const deposit_irr = deal_type === 'rent' ? [330, 580, 810, 1150, 1450][i % 5] * 10_000_000 : null;
    const monthly_rent_irr = deal_type === 'rent' ? [21, 33, 46, 62, 78][i % 5] * 10_000_000 : null;
    const status = i < 8 ? (deal_type === 'sale' ? 'sold' : 'rented')
      : i <= 22 ? 'active'
      : i <= 25 ? 'pending_approval'
      : i === 26 ? 'reserved'
      : 'expired';
    const assigned = i < 8 ? c.owner
      : i <= 22 ? advisorIds[(i + 2) % 8]
      : i <= 25 ? advisorIds[(i - 20) % 8]
      : i === 26 ? advisorIds[2]
      : advisorIds[6];
    const valid_until = status === 'expired' ? iso(addDays(now, -3))
      : status === 'active' ? iso(addDays(now, i % 5 === 0 ? 4 + (i % 3) : 18 + (i % 30)))
      : status === 'pending_approval' ? iso(addDays(now, 12))
      : iso(addDays(now, 30));
    const features = [FEATURES[i % FEATURES.length], FEATURES[(i + 3) % FEATURES.length], FEATURES[(i + 5) % FEATURES.length]];
    const title = `${property_type} ${area} متری ${region}`;
    const id = insert(
      `INSERT INTO properties (code, title, owner_name, owner_phone, property_type, deal_type, region, address, area, bedrooms, bathrooms,
        floor, total_floors, build_year, price_irr, deposit_irr, monthly_rent_irr, features, status, assigned_staff_id, reviewer_id,
        valid_until, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `DEMO-PRP-${String(i + 1).padStart(4, '0')}`,
      title,
      ['کیومرث دشتی‌زاده', 'فریبا تنگستانی', 'خانوادهٔ رستگار', 'شرکت ساختمانی نخل آبی (نمایشی)', 'بهمن عمارتی', 'شهلا بردستانی', 'خانوادهٔ صبوری', 'شرکت سرمایه‌گذاری خلیج نمونه (نمایشی)', 'فریدون کنعانی', 'نرگس برزگر', 'خانوادهٔ آذری', 'شرکت عمران ساحل نمونه (نمایشی)', 'مسعود بحرانی', 'لیلا درویشی', 'خانوادهٔ فرهمند', 'شرکت مسکن نخل نمونه (نمایشی)', 'رحیم دلاور', 'سمیرا کازرونی', 'خانوادهٔ رفیعی', 'شرکت توسعهٔ بندر نمونه (نمایشی)', 'اردشیر نوری', 'مهین تنگسیری', 'خانوادهٔ شبانکاره', 'شرکت ساختمانی آفتاب نمونه (نمایشی)', 'کاوه زنگنه', 'پریوش دشتی', 'خانوادهٔ کمالی', 'شرکت گروه ملک نمونه (نمایشی)'][i % 28],
      `DEMO-OWNER-${String(3000 + i).padStart(4, '0')}`,
      property_type,
      deal_type,
      region,
      `بوشهر، محلهٔ نمایشی ${region}، خیابان نمونهٔ ${1 + (i % 20)}، پلاک نمایشی ${100 + i}`,
      area,
      bedrooms,
      bedrooms === null ? null : Math.max(1, bedrooms - 1),
      (i % 5) + 1,
      5 + (i % 4),
      1392 + (i % 11),
      price_irr,
      deposit_irr,
      monthly_rent_irr,
      JSON.stringify(features),
      status,
      assigned,
      status === 'pending_approval' ? null : staff['sales.manager'],
      valid_until,
      `فایل نمایشی با مشخصات ساختگی؛ مناسب ${deal_type === 'sale' ? 'فروش' : 'اجاره'} در منطقهٔ ${region}.`,
      iso(addDays(now, -(8 + ((i * 5) % 70)))),
      iso(addDays(now, -(1 + (i % 12)))),
    );
    properties.push({ id, title, property_type, deal_type, region, area, price_irr, deposit_irr, monthly_rent_irr, owner: assigned, status });
  }

  // معامله‌ها
  const deals = [];
  for (let i = 0; i < 8; i += 1) {
    const p = properties[i];
    const c = customers[i];
    const value = p.deal_type === 'rent' ? p.deposit_irr + p.monthly_rent_irr * 12 : p.price_irr;
    const closed = addDays(now, -(3 + i * 2));
    const opened = addDays(closed, -(22 + (i % 4) * 5));
    const id = insert(
      `INSERT INTO deals (code, title, customer_id, property_id, owner_staff_id, stage, status, value_irr, opened_at, expected_close_at, closed_at, notes, created_at)
       VALUES (?, ?, ?, ?, ?, 'won', 'won', ?, ?, ?, ?, ?, ?)`,
      `DEMO-DEAL-${String(i + 1).padStart(4, '0')}`,
      `معاملهٔ ${CUSTOMER_NAMES[i]} — ${p.title}`,
      c.id, p.id, c.owner, value, iso(opened), iso(closed), iso(closed), 'معاملهٔ موفق نمایشی', iso(opened),
    );
    deals.push({ id, customer: c, property: p, owner: c.owner, status: 'won', type: p.deal_type, value });
  }
  for (let i = 8; i < 12; i += 1) {
    const c = customers[i];
    const p = properties[8 + (i - 8)];
    const closed = addDays(now, -(3 + (i - 8) * 3));
    const opened = addDays(closed, -(18 + (i % 3) * 6));
    const value = p.deal_type === 'rent' ? p.deposit_irr + p.monthly_rent_irr * 12 : p.price_irr;
    const id = insert(
      `INSERT INTO deals (code, title, customer_id, property_id, owner_staff_id, stage, status, value_irr, loss_reason, opened_at, expected_close_at, closed_at, notes, created_at)
       VALUES (?, ?, ?, ?, ?, 'lost', 'lost', ?, ?, ?, ?, ?, ?, ?)`,
      `DEMO-DEAL-${String(i + 1).padStart(4, '0')}`,
      `فرصت از دست‌رفتهٔ ${CUSTOMER_NAMES[i]} — ${p.title}`,
      c.id, p.id, c.owner, value, LOSS_REASONS[i - 8], iso(opened), iso(closed), iso(closed), 'فرصت ناموفق نمایشی', iso(opened),
    );
    deals.push({ id, customer: c, property: p, owner: c.owner, status: 'lost', type: p.deal_type, value });
  }
  // دو فرصت باز
  {
    const c = customers[34];
    const p = properties[26];
    const value = p.deposit_irr + p.monthly_rent_irr * 12;
    const opened = addDays(now, -18);
    const id = insert(
      `INSERT INTO deals (code, title, customer_id, property_id, owner_staff_id, stage, status, value_irr, opened_at, expected_close_at, notes, created_at)
       VALUES ('DEMO-DEAL-0013', ?, ?, ?, ?, 'negotiation', 'open', ?, ?, ?, ?, ?)`,
      `مذاکرهٔ ${CUSTOMER_NAMES[34]} — ${p.title}`, c.id, p.id, c.owner, value, iso(opened), iso(addDays(now, 7)), 'فرصت باز نمایشی در مرحلهٔ مذاکره', iso(opened),
    );
    deals.push({ id, customer: c, property: p, owner: c.owner, status: 'open', type: p.deal_type, value, stage: 'negotiation' });
  }
  {
    const c = customers[39];
    const p = properties[13];
    const value = p.deal_type === 'rent' ? p.deposit_irr + p.monthly_rent_irr * 12 : p.price_irr;
    const opened = addDays(now, -9);
    const id = insert(
      `INSERT INTO deals (code, title, customer_id, property_id, owner_staff_id, stage, status, value_irr, opened_at, expected_close_at, notes, created_at)
       VALUES ('DEMO-DEAL-0014', ?, ?, ?, ?, 'contract', 'open', ?, ?, ?, ?, ?)`,
      `تنظیم قرارداد ${CUSTOMER_NAMES[39]} — ${p.title}`, c.id, p.id, c.owner, value, iso(opened), iso(addDays(now, 5)), 'فرصت باز نمایشی در مرحلهٔ تنظیم قرارداد', iso(opened),
    );
    deals.push({ id, customer: c, property: p, owner: c.owner, status: 'open', type: p.deal_type, value, stage: 'contract' });
  }

  // قراردادها، کمیسیون، دفتر مالی و تسویه
  const contracts = [];
  for (let i = 0; i < 8; i += 1) {
    const d = deals[i];
    const p = properties[i];
    const status = i <= 5 ? 'active' : i === 6 ? 'completed' : 'pending_approval';
    const createdAt = addDays(now, -(20 - i * 2));
    const start = addDays(now, -(15 - i));
    const end = p.deal_type === 'rent' ? addDays(start, 365) : addDays(start, 30);
    const total = p.deal_type === 'rent' ? p.deposit_irr + p.monthly_rent_irr * 12 : p.price_irr;
    const id = insert(
      `INSERT INTO contracts (code, deal_id, customer_id, property_id, contract_type, total_amount_irr, deposit_irr, monthly_rent_irr, start_date, end_date, status,
        commission_sale_bps, commission_rent_bps, commission_split, created_by, approved_by, approved_at, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 50, 5000, ?, ?, ?, ?, ?, ?)`,
      `DEMO-CTR-${String(i + 1).padStart(4, '0')}`, d.id, d.customer.id, p.id, p.deal_type, total,
      p.deal_type === 'rent' ? p.deposit_irr : 0, p.deal_type === 'rent' ? p.monthly_rent_irr : 0,
      shortDate(start), shortDate(end), status, '{"advisor":60,"supervisor":25,"contract_manager":15}',
      d.owner, status === 'pending_approval' ? null : staff['contract.manager'],
      status === 'pending_approval' ? null : iso(addDays(createdAt, 1)),
      `قرارداد نمایشی ${p.deal_type === 'sale' ? 'فروش' : 'اجاره'} با اطلاعات کاملاً ساختگی`, iso(createdAt),
    );
    contracts.push({ id, deal: d, property: p, status, type: p.deal_type, total, createdAt });

    if (status !== 'pending_approval') {
      const commissions = createCommissionsForContract(db, id, staff['contract.manager'], iso(addDays(createdAt, 1)));
      // دریافت نمایشی
      const ledgerCode = `LED-${String(id).padStart(4, '0')}-R`;
      const receiptAmount = p.deal_type === 'rent' ? p.deposit_irr : total;
      insert(
        `INSERT INTO ledger_entries (code, contract_id, kind, direction, amount_irr, description, entry_date, status, created_by, created_at)
         VALUES (?, ?, 'contract_receipt', 'in', ?, ?, ?, 'posted', ?, ?)`,
        ledgerCode, id, receiptAmount, `دریافت شبیه‌سازی‌شدهٔ وجه قرارداد DEMO-CTR-${String(i + 1).padStart(4, '0')}`,
        shortDate(addDays(now, -(10 - i))), staff['finance.manager'], iso(addDays(now, -(10 - i))),
      );
      // پرداخت برخی کمیسیون‌ها برای نمایش تسویه
      if (i % 2 === 0 || i === 1) {
        for (const c of commissions) payCommission(db, c.id, staff['finance.manager'], iso(addDays(now, -(2 + i))));
      } else if (i % 3 === 0 && commissions.length) {
        payCommission(db, commissions[0].id, staff['finance.manager'], iso(addDays(now, -(1 + i))));
      }
    }
  }
  // چند هزینهٔ نمایشی
  for (let i = 0; i < 3; i += 1) {
    insert(
      `INSERT INTO ledger_entries (code, contract_id, kind, direction, amount_irr, description, entry_date, status, created_by, created_at)
       VALUES (?, ?, 'expense', 'out', ?, ?, ?, 'posted', ?, ?)`,
      `LED-EXP-${String(i + 1).padStart(3, '0')}`, contracts[i].id, [180_000_000, 95_000_000, 140_000_000][i],
      ['هزینهٔ عکاسی و تور مجازی نمایشی', 'هزینهٔ تبلیغات نمایشی', 'هزینهٔ ایاب‌وذهاب بازدید نمایشی'][i],
      shortDate(addDays(now, -(5 + i * 3))), staff['accountant'], iso(addDays(now, -(5 + i * 3))),
    );
  }

  // فعالیت‌ها: ۵ رخداد برای هر مشتری
  const actTypes = [
    ['call', 'تماس تلفنی شبیه‌سازی‌شده'],
    ['message', 'پیام پیگیری شبیه‌سازی‌شده'],
    ['note', 'یادداشت داخلی'],
    ['followup', 'به‌روزرسانی نیازها'],
    ['meeting', 'هماهنگی جلسه'],
  ];
  for (let i = 0; i < 40; i += 1) {
    const c = customers[i];
    for (let k = 0; k < 5; k += 1) {
      const [type, title] = actTypes[(i + k) % actTypes.length];
      const happened = new Date(now.getTime() - (((i * 7 + k * 5 + 1) % 38) * DAY + ((k + 1) * 2 + (i % 5)) * HOUR));
      const body = type === 'call'
        ? `تماس نمایشی با ${CUSTOMER_NAMES[i]} دربارهٔ ${c.request_type === 'buy' ? 'خرید' : 'اجاره'} ${c.property_type} در ${c.region}؛ نتیجه در پرونده ثبت شد.`
        : type === 'message'
          ? `پیام شبیه‌سازی‌شده برای هماهنگی بازدید؛ هیچ پیام واقعی ارسال نشد.`
          : type === 'note'
            ? `یادداشت مشاور: مشتری روی ${c.request_type === 'buy' ? 'محدودهٔ بودجه' : 'مبلغ ودیعه و اجاره'} حساس است.`
            : type === 'followup'
              ? `نیازهای ثبت‌شده بازبینی شد؛ گزینه‌های هم‌خوان برای پیشنهاد بعدی علامت‌گذاری شدند.`
              : `هماهنگی زمان جلسهٔ نمایشی با مشتری؛ جزئیات در بخش جلسات قابل پیگیری است.`;
      insert(
        'INSERT INTO activities (customer_id, property_id, staff_id, type, title, body, happened_at) VALUES (?, NULL, ?, ?, ?, ?, ?)',
        c.id, c.owner, type, title, body, iso(happened),
      );
    }
  }

  // جلسات و بازدیدها
  const visitSpecs = [
    { offset: 0, hour: 9, minute: 0, duration: 45, customer: 25, property: 10, status: 'completed', result: 'مشتری از متراژ و نورگیری راضی بود؛ ارسال پیشنهاد قیمت در دستور کار است.' },
    { offset: 0, hour: 10, minute: 30, duration: 45, customer: 29, property: 11, status: 'scheduled' },
    { offset: 0, hour: 12, minute: 0, duration: 30, customer: 39, property: 13, status: 'scheduled', title: 'بازدید نهایی پیش از قرارداد' },
    { offset: 1, hour: 11, minute: 0, duration: 45, customer: 30, property: 14, status: 'scheduled' },
    { offset: 2, hour: 16, minute: 0, duration: 45, customer: 31, property: 15, status: 'scheduled' },
    { offset: 3, hour: 10, minute: 0, duration: 45, customer: 37, property: 16, status: 'scheduled' },
    { offset: 4, hour: 17, minute: 0, duration: 30, customer: 38, property: 17, status: 'scheduled' },
    { offset: 5, hour: 12, minute: 0, duration: 45, customer: 24, property: 18, status: 'scheduled' },
    { offset: -1, hour: 11, minute: 0, duration: 45, customer: 32, property: 19, status: 'completed', result: 'بازدید انجام شد؛ مشتری برای مقایسهٔ دو گزینه زمان خواست.' },
    { offset: -2, hour: 16, minute: 0, duration: 45, customer: 33, property: 20, status: 'completed', result: 'مشتری گزینه را پسندید و درخواست بررسی تخفیف کرد.' },
    { offset: -3, hour: 10, minute: 0, duration: 45, customer: 34, property: 26, status: 'completed', result: 'جلسهٔ مذاکره برگزار شد؛ پیشنهاد نهایی در حال آماده‌سازی است.' },
    { offset: -4, hour: 12, minute: 0, duration: 45, customer: 35, property: 21, status: 'completed', result: 'بازدید انجام شد؛ نیاز به بازدید دوم توسط همسر مشتری وجود دارد.' },
    { offset: -5, hour: 17, minute: 0, duration: 45, customer: 36, property: 22, status: 'completed', result: 'بازدید مثبت بود؛ مشتری منتظر بررسی مالک است.' },
    { offset: -6, hour: 9, minute: 30, duration: 45, customer: 25, property: 8, status: 'completed', result: 'فایل از نظر مشتری مناسب نبود؛ معیارهای بودجه اصلاح شد.' },
    { offset: -7, hour: 15, minute: 0, duration: 30, customer: 23, property: 9, status: 'completed', result: 'بازدید کوتاه انجام شد؛ مشتری نیاز به پارکینگ را اضافه کرد.' },
    { offset: -8, hour: 11, minute: 30, duration: 45, customer: 26, property: 10, status: 'completed', result: 'مشتری برای تصمیم‌گیری زمان خواست.' },
    { offset: 2, hour: 14, minute: 0, duration: 45, customer: 28, property: 9, status: 'cancelled', notes: 'جابه‌جایی درخواست مشتری' },
    { offset: -2, hour: 13, minute: 0, duration: 45, customer: 27, property: 8, status: 'cancelled', notes: 'لغو توسط مشتری' },
    { offset: 3, hour: 18, minute: 0, duration: 30, customer: 22, property: 11, status: 'cancelled', notes: 'تغییر برنامهٔ مالک' },
    { offset: -1, hour: 17, minute: 0, duration: 30, customer: 15, property: 12, status: 'no_show', notes: 'مشتری در زمان هماهنگ‌شده حاضر نشد.' },
  ];
  visitSpecs.forEach((v, i) => {
    const c = customers[v.customer];
    const p = properties[v.property];
    const start = dayAt(v.offset, v.hour, v.minute);
    const end = addMinutes(start, v.duration);
    insert(
      `INSERT INTO visits (code, title, customer_id, property_id, staff_id, start_at, end_at, location, status, result, notes, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `DEMO-VIS-${String(i + 1).padStart(4, '0')}`,
      v.title || `بازدید ${p.title} با ${c.id ? CUSTOMER_NAMES[v.customer] : 'مشتری'}`,
      c.id, p.id, c.owner, iso(start), iso(end), `بازدید میدانی — ${p.region}`, v.status, v.result || null, v.notes || null, c.owner, iso(addDays(now, -6)),
    );
  });

  // وظایف
  const overdueTitles = [
    'تماس فوری برای تکمیل نیازهای مشتری',
    'پیگیری نتیجهٔ بازدید و ثبت یادداشت',
    'ارسال خلاصهٔ پیشنهاد فایل‌ها به مشتری',
    'هماهنگی بازدید دوم با مالک',
    'به‌روزرسانی بودجه و اولویت‌های مشتری',
    'پیگیری مدارک هویتی مشتری',
    'بررسی درخواست تخفیف با مدیر فروش',
    'تماس یادآوری برای تصمیم نهایی',
  ];
  for (let j = 0; j < 8; j += 1) {
    const c = customers[16 + j];
    const due = addDays(now, -(1 + (j % 5)));
    insert(
      `INSERT INTO tasks (code, title, description, customer_id, property_id, assignee_id, created_by, due_at, priority, status, category, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'followup', ?)`,
      `DEMO-TSK-${String(j + 1).padStart(4, '0')}`, `${overdueTitles[j]} — ${CUSTOMER_NAMES[16 + j]}`,
      'وظیفهٔ نمایشی سررسیدگذشته؛ نیازمند پیگیری در محیط نمایشی.',
      c.id, properties[8 + j].id, c.owner, staff[j < 4 ? 'team.central' : 'team.coast'], iso(due),
      ['high', 'medium', 'urgent'][j % 3], iso(addDays(due, -3)),
    );
  }
  const financeOverdue = [
    { assignee: 'accountant', contract: 1, title: 'تأیید سند دریافت نمایشی قرارداد', priority: 'high' },
    { assignee: 'contract.manager', contract: 2, title: 'بررسی اصلاحیهٔ متن قرارداد', priority: 'medium' },
    { assignee: 'accountant', contract: 3, title: 'تسویهٔ کمیسیون پرداخت‌نشده', priority: 'urgent' },
    { assignee: 'contract.manager', contract: 4, title: 'پیگیری امضای نسخهٔ نهایی', priority: 'medium' },
  ];
  financeOverdue.forEach((t, k) => {
    const contract = contracts[t.contract - 1];
    const due = addDays(now, -(2 + k));
    insert(
      `INSERT INTO tasks (code, title, description, customer_id, property_id, assignee_id, created_by, due_at, priority, status, category, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'finance_referral', ?)`,
      `DEMO-TSK-${String(9 + k).padStart(4, '0')}`, `${t.title} — DEMO-CTR-${String(t.contract).padStart(4, '0')}`,
      'ارجاع نمایشی به واحد مالی و قرارداد؛ محرمانگی داده در سرور بررسی می‌شود.',
      contract.deal.customer.id, contract.property.id, staff[t.assignee], staff['sales.manager'], iso(due), t.priority, iso(addDays(due, -3)),
    );
  });
  const upcomingTitles = [
    'هماهنگی بازدید اولیه', 'ارسال فایل‌های پیشنهادی', 'تماس تأیید نیازها', 'بررسی مدارک مالک',
    'پیگیری قرارداد اجاره', 'به‌روزرسانی تاریخ اعتبار فایل', 'ثبت نتیجهٔ جلسه', 'دعوت مشتری به بازدید دوم',
  ];
  for (let j = 0; j < 8; j += 1) {
    const c = customers[24 + j];
    let due = dayAt(j < 4 ? 0 : 1, 18, 0);
    if (due < now) due = addDays(due, 1);
    insert(
      `INSERT INTO tasks (code, title, description, customer_id, property_id, assignee_id, created_by, due_at, priority, status, category, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'followup', ?)`,
      `DEMO-TSK-${String(13 + j).padStart(4, '0')}`, `${upcomingTitles[j]} — ${CUSTOMER_NAMES[24 + j]}`,
      'وظیفهٔ نمایشی در انتظار انجام.', c.id, properties[8 + ((j + 3) % 15)].id, c.owner, staff[j < 4 ? 'team.central' : 'team.coast'], iso(due),
      ['medium', 'high'][j % 2], iso(addDays(now, -1)),
    );
  }
  for (let j = 0; j < 4; j += 1) {
    const c = customers[14 + j];
    insert(
      `INSERT INTO tasks (code, title, description, customer_id, property_id, assignee_id, created_by, due_at, priority, status, category, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', 'followup', ?)`,
      `DEMO-TSK-${String(21 + j).padStart(4, '0')}`, `پیگیری در حال انجام — ${CUSTOMER_NAMES[14 + j]}`,
      'وظیفهٔ نمایشی در حال انجام.', c.id, properties[8 + j].id, c.owner, staff['sales.manager'], iso(addDays(now, 2 + j)), 'medium', iso(addDays(now, -2)),
    );
  }
  for (let j = 0; j < 12; j += 1) {
    const c = customers[(j * 3) % 40];
    const due = addDays(now, -(1 + (j % 12)));
    insert(
      `INSERT INTO tasks (code, title, description, customer_id, property_id, assignee_id, created_by, due_at, priority, status, category, completed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', 'followup', ?, ?)`,
      `DEMO-TSK-${String(25 + j).padStart(4, '0')}`, `پیگیری انجام‌شده — ${CUSTOMER_NAMES[(j * 3) % 40]}`,
      'وظیفهٔ نمایشی تکمیل‌شده.', c.id, properties[8 + (j % 15)].id, c.owner, c.owner, iso(due),
      ['low', 'medium', 'high'][j % 3], iso(addMinutes(due, 90)), iso(addDays(due, -2)),
    );
  }

  // صندوق خروجی شبیه‌سازی‌شده
  const outboxSamples = [
    ['sms', 'DEMO-PHONE-2000', 'یادآور جلسه', 'یادآور جلسهٔ نمایشی برای امروز؛ هیچ پیام واقعی ارسال نشد.', 'visit', 2],
    ['telegram', '@demo_advisor_01', 'اعلان وظیفهٔ معوق', 'یک وظیفهٔ نمایشی از سررسید گذشته است؛ لطفاً در پنل بررسی کنید.', 'task', 1],
    ['whatsapp', 'DEMO-PHONE-2012', 'پیگیری پیشنهاد فایل', 'خلاصهٔ فایل‌های پیشنهادی نمایشی آماده است؛ ارسال واقعی غیرفعال است.', 'customer', 17],
    ['sms', 'DEMO-PHONE-2007', 'یادآور تماس اولیه', 'مشتری نمایشی در انتظار نخستین تماس است.', 'customer', 29],
    ['payment', 'MOCK-PAY-0001', 'تسویهٔ نمایشی', 'پرداخت نمایشی کمیسیون ثبت شد؛ هیچ تراکنش بانکی انجام نشد.', 'commission', 1],
    ['email', 'demo.02@khanvilla.example', 'خلاصهٔ روزانه', 'خلاصهٔ فعالیت نمایشی تیم آماده شد.', 'report', 1],
  ];
  outboxSamples.forEach((o, i) => {
    insert(
      `INSERT INTO outbox (channel, recipient, template, body, status, related_type, related_id, dedupe_key, created_at)
       VALUES (?, ?, ?, ?, 'simulated', ?, ?, ?, ?)`,
      o[0], o[1], o[2], o[3], o[4], o[5], `seed-outbox:${i + 1}`, iso(new Date(now.getTime() - (i + 1) * 3 * HOUR)),
    );
  });

  // ثبت نهایی حسابرسی
  insert(
    'INSERT INTO audit_log (staff_id, action, entity_type, entity_id, details, created_at) VALUES (?, ?, ?, NULL, ?, ?)',
    staff.admin, 'demo.seed', 'environment', JSON.stringify({ customers: 40, properties: 28, staff: 16, visits: 20, tasks: 36, deals: 14, contracts: 8 }), iso(now),
  );
}
