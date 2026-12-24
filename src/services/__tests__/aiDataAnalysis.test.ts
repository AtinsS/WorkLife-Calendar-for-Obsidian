import {
  analyzeGenericDataset,
  analyzeJobDataset,
  cacheAnalyzedDataset,
  clearAnalyzedDatasetCache,
  computeNumericStats,
  detectSourceDiscrepancies,
  extractDatasetFromJson,
  extractSkillKeywords,
  getCachedAnalyzedDataset,
} from "../aiDataAnalysis";

const sampleSkillboxJson = JSON.stringify({
  company: {
    name: "Центр развития карьеры Skillbox",
    description: "<p>Помогаем нашим выпускникам найти работу</p>",
  },
  publications: [
    {
      publishedJobId: 101,
      title: "Графический дизайнер на фриланс (удаленно)",
      salaryFrom: 50000,
      salaryTo: 90000,
      city: "",
      workplaceType: "Remote",
      employmentType: "Project",
      publishDateTime: "2026-12-20T10:00:00Z",
      description: "<p>Дизайн баннеров в Figma и Photoshop, работа с Canva</p>",
      externalPublicationUrl: "/skillbox/101",
    },
    {
      publishedJobId: 102,
      title: "ML-инженер (удаленно, РФ)",
      salaryFrom: 0,
      salaryTo: 0,
      city: "",
      workplaceType: "Remote",
      employmentType: "Halftime",
      publishDateTime: "2026-12-22T10:00:00Z",
      description: "<p>Python, PyTorch, Computer Vision. Оплата 40 тыс. руб.</p>",
      externalPublicationUrl: "/skillbox/102",
    },
    {
      publishedJobId: 103,
      title: "SMM-специалист (гибрид, Москва)",
      salaryFrom: 60000,
      salaryTo: 60000,
      city: "Москва",
      workplaceType: "Hybrid",
      employmentType: "Fulltime",
      publishDateTime: "2026-12-15T10:00:00Z",
      description: "<p>Ведение соцсетей, контент-план, таргет и аналитика</p>",
      externalPublicationUrl: "/skillbox/103",
    },
    {
      publishedJobId: 104,
      title: "Ассистент бухгалтера (офис, Минск)",
      salaryFrom: 0,
      salaryTo: 0,
      city: "Минск",
      workplaceType: "Office",
      employmentType: "Fulltime",
      publishDateTime: "2025-05-10T10:00:00Z",
      description: "<p>Работа с 1С и первичной документацией</p>",
      externalPublicationUrl: "/skillbox/104",
    },
  ],
});

describe("aiDataAnalysis", () => {
  beforeEach(() => clearAnalyzedDatasetCache());

  it("computes exact numeric statistics including median, avg, min, max, sum", () => {
    expect(computeNumericStats([10, 50, 20, 40])).toEqual({
      count: 4,
      min: 10,
      max: 50,
      sum: 120,
      avg: 30,
      median: 30,
    });
    expect(computeNumericStats([100, 300, 200])).toEqual({
      count: 3,
      min: 100,
      max: 300,
      sum: 600,
      avg: 200,
      median: 200,
    });
    expect(computeNumericStats([])).toBeNull();
  });

  it("extracts datasets and identifies job portals cleanly", () => {
    const ds = extractDatasetFromJson(sampleSkillboxJson, "https://jobs.friend.work/skillbox");
    expect(ds).not.toBeNull();
    expect(ds?.title).toBe("Центр развития карьеры Skillbox");
    expect(ds?.isJobDataset).toBe(true);
    expect(ds?.items).toHaveLength(4);
  });

  it("extracts RU/EN skills with counts and percentages", () => {
    const skills = extractSkillKeywords([
      "Дизайнер Figma и Photoshop",
      "Веб-дизайн в Figma",
      "Python ML Engineer",
    ]);
    const figma = skills.find((s) => s.term === "Figma");
    expect(figma).toEqual({ term: "Figma", count: 2, pct: 66.7 });
    expect(skills.some((s) => s.term === "ML / AI")).toBe(true);
  });

  it("runs summarize, filter_and_rank, compare, keyword_stats, and distribution on job datasets", () => {
    const ds = extractDatasetFromJson(sampleSkillboxJson);
    expect(ds).not.toBeNull();
    if (!ds) return;
    const summary = analyzeJobDataset(ds.items, {
      title: ds.title,
      pageUrl: "https://jobs.friend.work/skillbox",
      action: "summarize",
    });
    expect(summary).toContain("Всего вакансий в наборе: 4");
    expect(summary).toContain("Удалённо: 2 (50%)");
    expect(summary).toContain("Гибрид: 1 (25%)");
    expect(summary).toContain("Офис: 1 (25%)");
    expect(summary).toContain("С указанной зарплатой в полях: 2 (50%)");
    expect(summary).toContain("медиана 65 000");
    expect(summary).toContain("в тексте описаний найдены суммы ещё в 1");

    const ranked = analyzeJobDataset(ds.items, {
      pageUrl: "https://jobs.friend.work/skillbox",
      action: "filter_and_rank",
      query: "дизайнер",
      workplaceType: "remote",
      minSalary: 40000,
    });
    expect(ranked).toContain("Найдено вакансий: 1 из 4");
    expect(ranked).toContain("Графический дизайнер");
    expect(ranked).toContain("https://jobs.friend.work/skillbox/101");

    const table = analyzeJobDataset(ds.items, {
      pageUrl: "https://jobs.friend.work/skillbox",
      action: "compare",
      workplaceType: "remote",
    });
    expect(table).toContain("| # | Вакансия | Зарплата | Формат / Город | Занятость | Дата |");
    expect(table).toContain("Графический дизайнер");
    expect(table).toContain("ML-инженер");

    const dist = analyzeJobDataset(ds.items, {
      action: "distribution",
      groupBy: "city",
    });
    expect(dist).toContain("Москва");
    expect(dist).toContain("Минск");

    const kw = analyzeJobDataset(ds.items, { action: "keyword_stats" });
    expect(kw).toContain("Figma");
  });

  it("analyzes generic structured datasets with exact numeric stats and Markdown tables", () => {
    const items = [
      { name: "Plan A", price: 1200, rating: 4.5, url: "https://a.test" },
      { name: "Plan B", price: 2000, rating: 4.8, url: "https://b.test" },
      { name: "Plan C", price: 800, rating: 4.2, url: "https://c.test" },
    ];
    const summary = analyzeGenericDataset(items, { title: "Тарифы", action: "summarize" });
    expect(summary).toContain("Всего записей: 3");
    expect(summary).toContain("price: count=3, мин=800, медиана=1");
    expect(summary).toContain("rating: count=3");

    const filtered = analyzeGenericDataset(items, {
      action: "filter_and_rank",
      field: "price",
      maxValue: 1500,
    });
    expect(filtered).toContain("Найдено записей: 2 из 3");
    expect(filtered).toContain("Plan A");
    expect(filtered).toContain("Plan C");

    const table = analyzeGenericDataset(items, {
      action: "compare",
      fields: ["name", "price", "rating"],
    });
    expect(table).toContain("| # | name | price | rating |");
  });

  it("detects cross-source discrepancies and reuses cached datasets", () => {
    const disc = detectSourceDiscrepancies([
      { url: "https://a.test", title: "A", text: "Цена 5000 рублей, срок 14 дней" },
      { url: "https://b.test", title: "B", text: "Цена 7000 рублей, срок 14 дней" },
    ]);
    expect(disc).toContain("Общие числовые значения");
    expect(disc).toContain("14");

    const ds = extractDatasetFromJson(sampleSkillboxJson);
    expect(ds).not.toBeNull();
    if (!ds) return;
    cacheAnalyzedDataset("https://jobs.friend.work/skillbox", {
      url: "https://jobs.friend.work/skillbox",
      title: ds.title,
      items: ds.items,
      isJobDataset: ds.isJobDataset,
      fetchedAt: Date.now(),
    });
    expect(getCachedAnalyzedDataset("https://jobs.friend.work/skillbox/")?.items).toHaveLength(4);
  });
});
