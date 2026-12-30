const STORAGE_KEY = 'calorielens_web_v1';
const LOCAL_PROXY_ENDPOINT = './api/gemini';
const INTERACTIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const API_REVISION = '2026-05-20';
const AVAILABLE_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'];
const FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];

const ACTIVITY_LEVELS = [
  { key: 'SEDENTARY', label: '久坐少動', multiplier: 1.2, desc: '辦公室工作、極少運動' },
  { key: 'LIGHT', label: '輕度活動', multiplier: 1.375, desc: '每週輕鬆運動 1–3 天' },
  { key: 'MODERATE', label: '中度活動', multiplier: 1.55, desc: '每週中等強度運動 3–5 天' },
  { key: 'ACTIVE', label: '高度活動', multiplier: 1.725, desc: '每週高強度運動 6–7 天' },
  { key: 'VERY_ACTIVE', label: '極高活動', multiplier: 1.9, desc: '體力勞動或每日兩次訓練' }
];

const MEAL_TYPES = [
  { key: 'BREAKFAST', label: '早餐' },
  { key: 'LUNCH', label: '午餐' },
  { key: 'DINNER', label: '晚餐' },
  { key: 'SNACK', label: '點心' }
];

function todayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function shiftDateStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + days);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function loadStore() {
  const defaults = {
    profile: {
      gender: 'MALE',
      age: 28,
      heightCm: 172,
      weightKg: 70,
      activityLevel: 'LIGHT',
      dailyDeficitGoal: 500
    },
    apiKey: '',
    preferredModel: 'gemini-3.5-flash-lite',
    foods: [],
    exercises: [],
    weights: [],
    recipes: [],
    dailyReviews: {}
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return {
      ...defaults,
      ...parsed,
      profile: { ...defaults.profile, ...(parsed.profile || {}) },
      dailyReviews: parsed.dailyReviews || {}
    };
  } catch {
    return defaults;
  }
}

function saveStore() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
}

function calculateSummary(profile, foods, exercises) {
  const base = 10 * profile.weightKg + 6.25 * profile.heightCm - 5 * profile.age;
  const bmr = Math.max(800, Math.round(profile.gender === 'MALE' ? base + 5 : base - 161));
  const act = ACTIVITY_LEVELS.find((a) => a.key === profile.activityLevel) || ACTIVITY_LEVELS[1];
  const tdee = Math.round(bmr * act.multiplier);
  const dailyTarget = Math.max(1000, tdee - profile.dailyDeficitGoal);

  const consumed = foods.reduce((s, f) => s + (Number(f.calories) || 0), 0);
  const burned = exercises.reduce((s, e) => s + (Number(e.caloriesBurned) || 0), 0);
  const protein = foods.reduce((s, f) => s + (Number(f.proteinGrams) || 0), 0);
  const carbs = foods.reduce((s, f) => s + (Number(f.carbsGrams) || 0), 0);
  const fat = foods.reduce((s, f) => s + (Number(f.fatGrams) || 0), 0);

  const effectiveBudget = dailyTarget + burned;
  return {
    bmr,
    tdee,
    dailyTarget,
    consumed,
    burned,
    remaining: effectiveBudget - consumed,
    deficit: tdee + burned - consumed,
    protein,
    carbs,
    fat,
    macroTargets: {
      protein: Math.round((effectiveBudget * 0.3) / 4),
      carbs: Math.round((effectiveBudget * 0.4) / 4),
      fat: Math.round((effectiveBudget * 0.3) / 9)
    }
  };
}

const FOOD_SCHEMA = {
  type: 'object',
  properties: {
    meal_summary: { type: 'string', description: '繁體中文簡短描述這份餐點。' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '食物名稱（繁體中文）' },
          serving_description: { type: 'string', description: '份量描述' },
          estimated_grams: { type: 'integer', description: '預估重量（克）' },
          calories: { type: 'integer', description: '預估熱量（kcal）' },
          protein_g: { type: 'number', description: '蛋白質（克）' },
          carbs_g: { type: 'number', description: '碳水化合物（克）' },
          fat_g: { type: 'number', description: '脂肪（克）' },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] }
        },
        required: [
          'name',
          'serving_description',
          'estimated_grams',
          'calories',
          'protein_g',
          'carbs_g',
          'fat_g',
          'confidence'
        ]
      }
    },
    notes: { type: 'string', description: '簡短營養提醒（繁體中文）' }
  },
  required: ['meal_summary', 'items']
};

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    score_label: { type: 'string', description: '簡短正向的今日表現標籤（例如：節奏超穩、蛋白質達標、繼續保持）' },
    praise: { type: 'string', description: '1 到 2 句具體鼓勵與肯定，結合使用者今日實際餐點與熱量赤字表現（繁體中文）' },
    suggestion: { type: 'string', description: '1 句實用且溫和的小建議，幫助達成減脂或健康目標（繁體中文）' }
  },
  required: ['score_label', 'praise', 'suggestion']
};

async function callGeminiWithFallback(inputArray, schema = FOOD_SCHEMA) {
  const apiKey = (store.apiKey || '').trim();
  if (!apiKey) {
    throw new Error('尚未設定 Gemini API Key，請先到「個人目標」分頁填入 API Key。');
  }
  const candidates = Array.from(new Set([store.preferredModel, ...FALLBACK_MODELS]));
  let lastError = null;

  for (const modelId of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const payload = {
        model: modelId,
        store: false,
        input: inputArray,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema
        }
      };
      if (modelId === 'gemini-3.8-flash') {
        payload.generation_config = { thinking_level: 'low' };
      }

      let res;
      let routeTag = '直連';
      try {
        // Call Gemini directly from the browser so it uses the user's own IP/region
        // (avoids Cloudflare edge PoPs like HKG that Gemini API restricts).
        // Omit Api-Revision header so CORS preflight succeeds cleanly.
        res = await fetch(INTERACTIONS_ENDPOINT, {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
      } catch (directErr) {
        if (directErr.name === 'AbortError') throw directErr;
        routeTag = '代理';
        res = await fetch(LOCAL_PROXY_ENDPOINT, {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey,
            'Content-Type': 'application/json',
            'Api-Revision': API_REVISION
          },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data?.error?.message || `HTTP ${res.status}`;
        if ([429, 500, 503, 504].includes(res.status)) {
          lastError = new Error(`${modelId} 忙碌或逾時 (${msg})`);
          continue;
        }
        throw new Error(`Gemini API 呼叫失敗 (${modelId}/${routeTag})：${msg}`);
      }

      const modelOutputs = (data.steps || []).filter((s) => s.type === 'model_output');
      const lastOutput = modelOutputs[modelOutputs.length - 1];
      const text = (lastOutput?.content || [])
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      if (!text) throw new Error('無法從 Gemini 回應中取得分析結果。');

      const parsed = JSON.parse(text);
      parsed.usedModel = modelId;
      return parsed;
    } catch (err) {
      if (err.name === 'AbortError') {
        lastError = new Error(`${modelId} 連線逾時`);
        continue;
      }
      if (lastError && err === lastError) continue;
      if (err.message?.includes('忙碌或逾時')) {
        lastError = err;
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error('所有 Gemini 模型目前皆忙碌或逾時，請稍後再試。');
}

function resizeImageToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const maxDim = 768;
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.max(1, Math.round(width * ratio));
          height = Math.max(1, Math.round(height * ratio));
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
        resolve({ dataUrl, base64: dataUrl.split(',')[1] });
      };
      img.onerror = () => reject(new Error('圖片格式不支援或已損毀。'));
      img.src = reader.result;
    };
    reader.onerror = () => reject(new Error('無法讀取圖片檔案。'));
    reader.readAsDataURL(file);
  });
}

let store = loadStore();
const ui = {
  tab: 'dashboard',
  selectedDate: todayStr(),
  analyzeMode: 'photo', // 'photo' | 'text'
  mealType: 'LUNCH',
  imageDataUrl: null,
  imageBase64: null,
  foodNameInput: '',
  portionInput: '1 份',
  isLoading: false,
  analysisResult: null,
  portionMultiplier: 1,
  errorMessage: '',
  bannerMessage: '',
  recipeSearch: '',
  statsRange: 'weekDaily', // 'weekDaily' | 'monthDaily' | 'weeklyTotals' | 'monthlyTotals'
  statsChartType: 'both', // 'both' | 'bar' | 'line'
  statsSelectedIdx: null,
  reviewLoading: false,
  reviewError: ''
};

function render() {
  const root = document.getElementById('app-content');
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === ui.tab);
  });

  if (ui.tab === 'dashboard') renderDashboard(root);
  else if (ui.tab === 'analyze') renderAnalyze(root);
  else if (ui.tab === 'recipes') renderRecipes(root);
  else if (ui.tab === 'stats') renderStats(root);
  else renderProfile(root);
}

function renderDashboard(root) {
  const dayFoods = store.foods.filter((f) => f.date === ui.selectedDate);
  const dayEx = store.exercises.filter((e) => e.date === ui.selectedDate);
  const sum = calculateSummary(store.profile, dayFoods, dayEx);

  const budget = Math.max(1, sum.dailyTarget + sum.burned);
  const progress = Math.min(1, Math.max(0, sum.consumed / budget));
  const circumference = 2 * Math.PI * 54;
  const dashOffset = circumference * (1 - progress);
  const isOver = sum.remaining < 0;

  const dateLabel =
    ui.selectedDate === todayStr()
      ? `今天 (${ui.selectedDate})`
      : ui.selectedDate;

  root.innerHTML = `
    <div class="card date-bar">
      <button class="btn btn-ghost" id="prev-day">◀</button>
      <button class="btn btn-ghost" id="today-btn">${esc(dateLabel)}</button>
      <button class="btn btn-ghost" id="next-day">▶</button>
    </div>

    <div class="card">
      <div class="row-between">
        <strong>今日熱量總覽</strong>
        <span class="badge ${sum.deficit < 0 ? 'surplus' : ''}">
          ${sum.deficit >= 0 ? `赤字 ${sum.deficit} kcal` : `盈餘 ${-sum.deficit} kcal`}
        </span>
      </div>
      <div class="summary-grid">
        <div class="ring-wrap">
          <svg width="136" height="136" viewBox="0 0 136 136">
            <circle cx="68" cy="68" r="54" fill="none" stroke="#e2e8f0" stroke-width="14"/>
            <circle cx="68" cy="68" r="54" fill="none"
              stroke="${isOver ? '#ef4444' : '#0d9488'}"
              stroke-width="14" stroke-linecap="round"
              stroke-dasharray="${circumference}"
              stroke-dashoffset="${dashOffset}"
              transform="rotate(-90 68 68)" />
          </svg>
          <div class="ring-center">
            <div class="stat-label">${isOver ? '超出' : '還可攝取'}</div>
            <div class="ring-value ${isOver ? 'over' : ''}">${Math.abs(sum.remaining)}</div>
            <div class="stat-label">kcal</div>
          </div>
        </div>
        <div class="stat-list">
          <div><div class="stat-label">每日目標</div><div class="stat-val">${sum.dailyTarget} kcal</div></div>
          <div><div class="stat-label">已攝取</div><div class="stat-val">${sum.consumed} kcal</div></div>
          <div><div class="stat-label">運動消耗</div><div class="stat-val">+${sum.burned} kcal</div></div>
          <div><div class="stat-label">預估 TDEE</div><div class="stat-val">${sum.tdee} kcal</div></div>
        </div>
      </div>
    </div>

    <div class="card">
      <strong>三大營養素</strong>
      ${macroBar('蛋白質', sum.protein, sum.macroTargets.protein, 'var(--protein)')}
      ${macroBar('碳水化合物', sum.carbs, sum.macroTargets.carbs, 'var(--carbs)')}
      ${macroBar('脂肪', sum.fat, sum.macroTargets.fat, 'var(--fat)')}
    </div>

    ${renderDailyReviewCard(ui.selectedDate)}

    ${MEAL_TYPES.map((meal) => {
      const items = dayFoods.filter((f) => f.mealType === meal.key);
      const total = items.reduce((s, i) => s + i.calories, 0);
      return `
        <div class="card">
          <div class="row-between">
            <div>
              <strong>${meal.label}</strong>
              <div class="food-meta">${total} kcal</div>
            </div>
            <div class="row-gap">
              <button class="btn btn-ghost" data-ai-meal="${meal.key}">✨ AI</button>
              <button class="btn btn-outline" data-add-meal="${meal.key}">＋ 新增</button>
            </div>
          </div>
          ${
            items.length === 0
              ? '<div class="muted" style="margin-top:8px;">尚未記錄任何食物</div>'
              : items
                  .map(
                    (f) => `
                  <div class="food-row">
                    <div>
                      <div><strong>${esc(f.name)}</strong></div>
                      <div class="food-meta">${esc(f.servingDescription)}${f.grams > 0 ? ` (${f.grams}g)` : ''} · 蛋 ${Math.round(f.proteinGrams)}g · 碳 ${Math.round(f.carbsGrams)}g · 脂 ${Math.round(f.fatGrams)}g</div>
                    </div>
                    <div class="row-gap">
                      <strong>${f.calories} kcal</strong>
                      <button class="btn btn-danger" title="修改份量或克數" data-edit-food="${f.id}">✏️</button>
                      <button class="btn btn-danger" title="存成記憶食譜" data-save-food-recipe="${f.id}">🔖</button>
                      <button class="btn btn-danger" title="刪除" data-del-food="${f.id}">🗑</button>
                    </div>
                  </div>`
                  )
                  .join('')
          }
        </div>
      `;
    }).join('')}

    <div class="card">
      <div class="row-between">
        <div>
          <strong>運動消耗</strong>
          <div class="food-meta">共 -${sum.burned} kcal</div>
        </div>
        <button class="btn btn-outline" id="add-exercise-btn">＋ 記錄運動</button>
      </div>
      ${
        dayEx.length === 0
          ? '<div class="muted" style="margin-top:8px;">今天尚未記錄運動</div>'
          : dayEx
              .map(
                (ex) => `
              <div class="food-row">
                <div>
                  <strong>${esc(ex.name)}</strong>
                  <div class="food-meta">${ex.durationMinutes} 分鐘</div>
                </div>
                <div class="row-gap">
                  <strong style="color:var(--primary-dark);">-${ex.caloriesBurned} kcal</strong>
                  <button class="btn btn-danger" data-del-ex="${ex.id}">🗑</button>
                </div>
              </div>`
              )
              .join('')
      }
    </div>
  `;

  root.querySelector('#prev-day').onclick = () => {
    ui.selectedDate = shiftDateStr(ui.selectedDate, -1);
    render();
  };
  root.querySelector('#next-day').onclick = () => {
    ui.selectedDate = shiftDateStr(ui.selectedDate, 1);
    render();
  };
  root.querySelector('#today-btn').onclick = () => {
    ui.selectedDate = todayStr();
    render();
  };
  root.querySelectorAll('[data-ai-meal]').forEach((btn) => {
    btn.onclick = () => {
      ui.mealType = btn.dataset.aiMeal;
      ui.tab = 'analyze';
      render();
    };
  });
  root.querySelectorAll('[data-add-meal]').forEach((btn) => {
    btn.onclick = () => openManualFoodModal(btn.dataset.addMeal);
  });
  root.querySelectorAll('[data-edit-food]').forEach((btn) => {
    btn.onclick = () => {
      const food = store.foods.find((f) => f.id === btn.dataset.editFood);
      if (food) openEditFoodModal(food);
    };
  });
  root.querySelectorAll('[data-del-food]').forEach((btn) => {
    btn.onclick = () => {
      store.foods = store.foods.filter((f) => f.id !== btn.dataset.delFood);
      saveStore();
      render();
    };
  });
  root.querySelectorAll('[data-save-food-recipe]').forEach((btn) => {
    btn.onclick = () => {
      const food = store.foods.find((f) => f.id === btn.dataset.saveFoodRecipe);
      if (!food) return;
      store.recipes.unshift({
        id: crypto.randomUUID(),
        name: food.name,
        servingDescription: food.servingDescription,
        grams: food.grams || 0,
        calories: food.calories,
        proteinGrams: food.proteinGrams,
        carbsGrams: food.carbsGrams,
        fatGrams: food.fatGrams,
        ingredientsSummary: ''
      });
      saveStore();
      alert(`已將「${food.name}」儲存至記憶食譜！`);
    };
  });
  root.querySelector('#add-exercise-btn').onclick = () => openExerciseModal();
  const reviewBtn = root.querySelector('#gen-daily-review-btn');
  if (reviewBtn) {
    reviewBtn.onclick = () => handleGenerateDailyReview(ui.selectedDate, sum, dayFoods, dayEx);
  }
  root.querySelectorAll('[data-del-ex]').forEach((btn) => {
    btn.onclick = () => {
      store.exercises = store.exercises.filter((e) => e.id !== btn.dataset.delEx);
      saveStore();
      render();
    };
  });
}

function renderDailyReviewCard(dateStr) {
  const rev = store.dailyReviews?.[dateStr];
  return `
    <div class="card" style="background:linear-gradient(135deg,#f0fdfa 0%,#ffffff 100%);border-color:#99f6e4;">
      <div class="row-between">
        <strong>✨ 今日 AI 營養師評價</strong>
        <button class="btn btn-outline" id="gen-daily-review-btn" ${ui.reviewLoading ? 'disabled' : ''}>
          ${ui.reviewLoading ? '產生中...' : rev ? '重新評價' : '產生今日評價'}
        </button>
      </div>
      ${ui.reviewError ? `<div class="alert error" style="margin-top:10px;">${esc(ui.reviewError)}</div>` : ''}
      ${
        rev
          ? `
            <div style="margin-top:10px;">
              <span class="badge">${esc(rev.score_label)}</span>
              ${rev.usedModel ? `<span class="food-meta" style="margin-left:6px;">(${esc(rev.usedModel)})</span>` : ''}
              <p style="margin:8px 0 6px;font-size:0.95rem;line-height:1.5;">${esc(rev.praise)}</p>
              <div class="food-meta" style="color:var(--primary-dark);">💡 <strong>小建議：</strong>${esc(rev.suggestion)}</div>
            </div>
          `
          : `<div class="muted" style="margin-top:8px;">記錄飲食後點選「產生今日評價」，AI 會根據你的熱量赤字與營養素給予鼓勵與建議！</div>`
      }
    </div>
  `;
}

async function handleGenerateDailyReview(dateStr, sum, dayFoods, dayEx) {
  if (dayFoods.length === 0 && dayEx.length === 0) {
    ui.reviewError = '這天還沒有任何飲食或運動紀錄喔！先記錄一餐再來評價吧。';
    render();
    return;
  }
  ui.reviewLoading = true;
  ui.reviewError = '';
  render();
  try {
    const mealsText = dayFoods
      .map((f) => `- ${MEAL_TYPES.find((m) => m.key === f.mealType)?.label || ''}：${f.name} (${f.servingDescription}, ${f.calories} kcal, 蛋${Math.round(f.proteinGrams)}g/碳${Math.round(f.carbsGrams)}g/脂${Math.round(f.fatGrams)}g)`)
      .join('\n');
    const exText = dayEx.length
      ? dayEx.map((e) => `- ${e.name} ${e.durationMinutes}分 (-${e.caloriesBurned} kcal)`).join('\n')
      : '無';
    const prompt = `請扮演溫暖、專業且具鼓勵性的營養教練，根據以下使用者 ${dateStr} 的紀錄給予簡短評價（繁體中文）：
每日目標攝取：${sum.dailyTarget} kcal（TDEE ${sum.tdee} kcal）
已攝取：${sum.consumed} kcal｜運動消耗：${sum.burned} kcal｜今日熱量赤字：${sum.deficit} kcal
蛋白質：${Math.round(sum.protein)}/${sum.macroTargets.protein}g｜碳水：${Math.round(sum.carbs)}/${sum.macroTargets.carbs}g｜脂肪：${Math.round(sum.fat)}/${sum.macroTargets.fat}g
飲食內容：
${mealsText || '無'}
運動內容：
${exText}`;

    const result = await callGeminiWithFallback([{ type: 'text', text: prompt }], REVIEW_SCHEMA);
    store.dailyReviews[dateStr] = result;
    saveStore();
  } catch (err) {
    ui.reviewError = err.message || '評價產生失敗，請稍後再試。';
  } finally {
    ui.reviewLoading = false;
    render();
  }
}

function macroBar(label, current, target, color) {
  const safe = Math.max(1, target);
  const pct = Math.min(100, Math.round((current / safe) * 100));
  return `
    <div class="macro-item">
      <div class="row-between">
        <span style="font-size:0.85rem;">${label}</span>
        <span style="font-size:0.85rem;font-weight:600;">${Math.round(current)} / ${target} g</span>
      </div>
      <div class="progress-track">
        <div class="progress-fill" style="width:${pct}%;background:${color};"></div>
      </div>
    </div>
  `;
}

function renderAnalyze(root) {
  const r = ui.analysisResult;
  const mult = ui.portionMultiplier;

  root.innerHTML = `
    <div class="card">
      <h2 style="margin:0 0 4px;">Gemini AI 熱量估算</h2>
      <div class="muted" style="margin-bottom:12px;">可用照片辨識，或直接輸入食物/料理名稱與份量估算。</div>

      <div class="row-gap" style="margin-bottom:10px;">
        <button class="chip ${ui.analyzeMode === 'photo' ? 'active' : ''}" id="mode-photo">📷 拍照 / 選圖</button>
        <button class="chip ${ui.analyzeMode === 'text' ? 'active' : ''}" id="mode-text">✍️ 輸入名稱估算</button>
      </div>

      <div class="row-gap" style="margin-bottom:12px;">
        ${MEAL_TYPES.map(
          (m) => `<button class="chip ${ui.mealType === m.key ? 'active' : ''}" data-meal="${m.key}">${m.label}</button>`
        ).join('')}
      </div>

      ${
        ui.analyzeMode === 'photo'
          ? `
            <div class="row-gap" style="margin-bottom:10px;">
              <label class="btn" style="flex:1;">
                📷 拍照 / 選圖
                <input type="file" id="photo-input" accept="image/*" capture="environment" hidden />
              </label>
              <label class="btn btn-outline" style="flex:1;">
                🖼 從相簿選取
                <input type="file" id="gallery-input" accept="image/*" hidden />
              </label>
            </div>
            ${
              ui.imageDataUrl
                ? `
                  <img class="preview-img" src="${ui.imageDataUrl}" alt="餐點預覽" />
                  <button class="btn btn-full" id="run-photo-ai" ${ui.isLoading ? 'disabled' : ''}>
                    ${ui.isLoading ? 'Gemini 分析中...' : '✨ 開始 Gemini 熱量分析'}
                  </button>
                `
                : ''
            }
          `
          : `
            <div class="field">
              <label>食物或料理名稱</label>
              <input id="text-food-name" type="text" placeholder="例：滷排骨便當、雞胸肉沙拉" value="${esc(ui.foodNameInput)}" />
            </div>
            <div class="field">
              <label>份量</label>
              <input id="text-food-portion" type="text" placeholder="例：1 份、半碗、200g" value="${esc(ui.portionInput)}" />
            </div>
            <button class="btn btn-full" id="run-text-ai" ${ui.isLoading ? 'disabled' : ''}>
              ${ui.isLoading ? 'Gemini 估算中...' : '✨ 估算食物熱量'}
            </button>
          `
      }
    </div>

    ${ui.errorMessage ? `<div class="alert error">${esc(ui.errorMessage)}</div>` : ''}
    ${ui.bannerMessage ? `<div class="alert success">${esc(ui.bannerMessage)}</div>` : ''}

    ${
      r
        ? `
      <div class="card">
        <div class="row-between">
          <strong>${esc(r.meal_summary)}</strong>
          ${r.usedModel ? `<span class="badge">${esc(r.usedModel)}</span>` : ''}
        </div>
        ${r.notes ? `<div class="muted" style="margin:6px 0;">${esc(r.notes)}</div>` : ''}

        <div style="margin:10px 0;">
          <div class="stat-label" style="margin-bottom:6px;">份量倍率調整</div>
          <div class="row-gap">
            ${[0.5, 1, 1.5, 2]
              .map(
                (v) =>
                  `<button class="chip ${mult === v ? 'active' : ''}" data-mult="${v}">${v}x</button>`
              )
              .join('')}
          </div>
        </div>

        ${r.items
          .map((item, idx) => {
            const kcal = Math.round(item.calories * mult);
            const g = Math.round(item.estimated_grams * mult);
            const p = Math.round(item.protein_g * mult * 10) / 10;
            const c = Math.round(item.carbs_g * mult * 10) / 10;
            const f = Math.round(item.fat_g * mult * 10) / 10;
            return `
              <div class="food-row">
                <div>
                  <strong>${esc(item.name)}</strong>
                  <div class="food-meta">${esc(item.serving_description)} (~${g}g) · 信心度: ${esc(item.confidence)}</div>
                  <div class="food-meta" style="color:var(--primary-dark);">${kcal} kcal · 蛋 ${p}g · 碳 ${c}g · 脂 ${f}g</div>
                </div>
                <button class="btn btn-danger" data-rm-item="${idx}">✕</button>
              </div>
            `;
          })
          .join('')}

        ${
          r.items.length > 0
            ? `
            <div style="display:flex;flex-direction:column;gap:8px;margin-top:12px;">
              <button class="btn btn-full" id="save-ai-meal">
                加入${MEAL_TYPES.find((m) => m.key === ui.mealType)?.label}（共 ${Math.round(
                r.items.reduce((s, i) => s + i.calories, 0) * mult
              )} kcal）
              </button>
              <button class="btn btn-outline btn-full" id="save-ai-recipe">🔖 存成記憶食譜</button>
            </div>
          `
            : ''
        }
      </div>
    `
        : ''
    }
  `;

  root.querySelector('#mode-photo').onclick = () => {
    ui.analyzeMode = 'photo';
    render();
  };
  root.querySelector('#mode-text').onclick = () => {
    ui.analyzeMode = 'text';
    render();
  };
  root.querySelectorAll('[data-meal]').forEach((b) => {
    b.onclick = () => {
      ui.mealType = b.dataset.meal;
      render();
    };
  });

  const handleFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const { dataUrl, base64 } = await resizeImageToBase64(file);
      ui.imageDataUrl = dataUrl;
      ui.imageBase64 = base64;
      ui.analysisResult = null;
      ui.errorMessage = '';
      ui.bannerMessage = '';
      render();
    } catch (err) {
      ui.errorMessage = err.message;
      render();
    }
  };
  const photoInput = root.querySelector('#photo-input');
  const galleryInput = root.querySelector('#gallery-input');
  if (photoInput) photoInput.onchange = handleFile;
  if (galleryInput) galleryInput.onchange = handleFile;

  const runPhotoBtn = root.querySelector('#run-photo-ai');
  if (runPhotoBtn) {
    runPhotoBtn.onclick = async () => {
      if (!ui.imageBase64) return;
      ui.isLoading = true;
      ui.errorMessage = '';
      ui.bannerMessage = '';
      render();
      try {
        ui.analysisResult = await callGeminiWithFallback([
          { type: 'image', data: ui.imageBase64, mime_type: 'image/jpeg' },
          {
            type: 'text',
            text: '請辨識這張食物照片中的所有餐點項目，估算每個項目的份量（克數）、熱量（kcal）以及蛋白質、碳水化合物、脂肪克數。請使用繁體中文回答，並確保各項目的熱量與三大營養素合理一致。'
          }
        ]);
        ui.portionMultiplier = 1;
      } catch (err) {
        ui.errorMessage = err.message || '分析失敗';
      } finally {
        ui.isLoading = false;
        render();
      }
    };
  }

  const nameEl = root.querySelector('#text-food-name');
  const portionEl = root.querySelector('#text-food-portion');
  if (nameEl) nameEl.oninput = (e) => (ui.foodNameInput = e.target.value);
  if (portionEl) portionEl.oninput = (e) => (ui.portionInput = e.target.value);

  const runTextBtn = root.querySelector('#run-text-ai');
  if (runTextBtn) {
    runTextBtn.onclick = async () => {
      const name = ui.foodNameInput.trim();
      const portion = ui.portionInput.trim() || '1 份';
      if (!name) {
        ui.errorMessage = '請輸入食物或料理名稱。';
        render();
        return;
      }
      ui.isLoading = true;
      ui.errorMessage = '';
      ui.bannerMessage = '';
      render();
      try {
        ui.analysisResult = await callGeminiWithFallback([
          {
            type: 'text',
            text: `請估算以下食物或料理的營養成分：\n食物/料理名稱：${name}\n份量：${portion}\n\n請拆解主要組成或直接列出項目，估算其克數、熱量（kcal）以及蛋白質、碳水化合物、脂肪克數。請使用繁體中文回答，並確保熱量與三大營養素合理一致。`
          }
        ]);
        ui.portionMultiplier = 1;
      } catch (err) {
        ui.errorMessage = err.message || '估算失敗';
      } finally {
        ui.isLoading = false;
        render();
      }
    };
  }

  root.querySelectorAll('[data-mult]').forEach((b) => {
    b.onclick = () => {
      ui.portionMultiplier = Number(b.dataset.mult);
      render();
    };
  });
  root.querySelectorAll('[data-rm-item]').forEach((b) => {
    b.onclick = () => {
      const idx = Number(b.dataset.rmItem);
      ui.analysisResult.items.splice(idx, 1);
      render();
    };
  });

  const saveMealBtn = root.querySelector('#save-ai-meal');
  if (saveMealBtn) {
    saveMealBtn.onclick = () => {
      r.items.forEach((item) => {
        store.foods.unshift({
          id: crypto.randomUUID(),
          date: ui.selectedDate,
          mealType: ui.mealType,
          name: item.name,
          servingDescription: mult === 1 ? item.serving_description : `${item.serving_description} × ${mult}`,
          grams: Math.round(item.estimated_grams * mult),
          calories: Math.round(item.calories * mult),
          proteinGrams: Math.round(item.protein_g * mult * 10) / 10,
          carbsGrams: Math.round(item.carbs_g * mult * 10) / 10,
          fatGrams: Math.round(item.fat_g * mult * 10) / 10
        });
      });
      saveStore();
      ui.bannerMessage = '已加入今日飲食紀錄！';
      render();
    };
  }

  const saveRecipeBtn = root.querySelector('#save-ai-recipe');
  if (saveRecipeBtn) {
    saveRecipeBtn.onclick = () => {
      const recipeName = prompt('請輸入記憶食譜名稱：', r.meal_summary.slice(0, 24));
      if (!recipeName || !recipeName.trim()) return;
      store.recipes.unshift({
        id: crypto.randomUUID(),
        name: recipeName.trim(),
        servingDescription: mult === 1 ? '1 份' : `${mult} 份`,
        grams: Math.round(r.items.reduce((s, i) => s + i.estimated_grams, 0) * mult),
        calories: Math.round(r.items.reduce((s, i) => s + i.calories, 0) * mult),
        proteinGrams: Math.round(r.items.reduce((s, i) => s + i.protein_g, 0) * mult * 10) / 10,
        carbsGrams: Math.round(r.items.reduce((s, i) => s + i.carbs_g, 0) * mult * 10) / 10,
        fatGrams: Math.round(r.items.reduce((s, i) => s + i.fat_g, 0) * mult * 10) / 10,
        ingredientsSummary: r.items.map((i) => `${i.name}(${i.serving_description})`).join('、')
      });
      saveStore();
      ui.bannerMessage = '已儲存至記憶食譜！';
      render();
    };
  }
}

function renderRecipes(root) {
  const q = ui.recipeSearch.trim().toLowerCase();
  const list = q
    ? store.recipes.filter(
        (r) =>
          r.name.toLowerCase().includes(q) ||
          (r.ingredientsSummary || '').toLowerCase().includes(q)
      )
    : store.recipes;

  root.innerHTML = `
    <div class="card">
      <div class="row-between">
        <div>
          <h2 style="margin:0;">記憶食譜</h2>
          <div class="muted">儲存常吃的餐點或自訂食譜，一鍵加入今日紀錄</div>
        </div>
        <button class="btn" id="new-recipe-btn">＋ 新增</button>
      </div>
      <div class="field" style="margin-top:12px;margin-bottom:0;">
        <input id="recipe-search" type="text" placeholder="搜尋食譜名稱或食材..." value="${esc(ui.recipeSearch)}" />
      </div>
    </div>

    ${
      list.length === 0
        ? `<div class="card" style="text-align:center;padding:28px;">
             <strong>${store.recipes.length === 0 ? '尚無記憶食譜' : '找不到符合的食譜'}</strong>
             <div class="muted" style="margin-top:6px;">可點右上角「＋ 新增」建立，或在 AI 估算結果按「存成記憶食譜」。</div>
           </div>`
        : list
            .map(
              (r) => `
          <div class="card">
            <div class="row-between">
              <div>
                <strong>${esc(r.name)}</strong>
                <div style="color:var(--primary-dark);font-weight:600;font-size:0.9rem;">
                  ${esc(r.servingDescription)}${r.grams > 0 ? ` (${r.grams}g)` : ''} · ${r.calories} kcal
                </div>
                <div class="food-meta">蛋 ${Math.round(r.proteinGrams)}g · 碳 ${Math.round(r.carbsGrams)}g · 脂 ${Math.round(r.fatGrams)}g</div>
                ${r.ingredientsSummary ? `<div class="muted" style="margin-top:4px;">${esc(r.ingredientsSummary)}</div>` : ''}
              </div>
              <button class="btn btn-danger" data-del-recipe="${r.id}">🗑</button>
            </div>
            <button class="btn btn-full" style="margin-top:10px;" data-use-recipe="${r.id}">加入今日紀錄</button>
          </div>`
            )
            .join('')
    }
  `;

  root.querySelector('#recipe-search').oninput = (e) => {
    ui.recipeSearch = e.target.value;
    render();
  };
  root.querySelector('#new-recipe-btn').onclick = () => openCreateRecipeModal();
  root.querySelectorAll('[data-del-recipe]').forEach((b) => {
    b.onclick = () => {
      store.recipes = store.recipes.filter((r) => r.id !== b.dataset.delRecipe);
      saveStore();
      render();
    };
  });
  root.querySelectorAll('[data-use-recipe]').forEach((b) => {
    b.onclick = () => {
      const recipe = store.recipes.find((r) => r.id === b.dataset.useRecipe);
      if (recipe) openUseRecipeModal(recipe);
    };
  });
}

function renderProfile(root) {
  const p = store.profile;
  const sum = calculateSummary(p, [], []);

  root.innerHTML = `
    <div class="card" style="background:var(--primary-light);color:var(--primary-dark);">
      <div class="grid-3" style="text-align:center;">
        <div><div class="stat-label" style="color:var(--primary-dark);">基礎代謝 BMR</div><strong>${sum.bmr} kcal</strong></div>
        <div><div class="stat-label" style="color:var(--primary-dark);">每日消耗 TDEE</div><strong>${sum.tdee} kcal</strong></div>
        <div><div class="stat-label" style="color:var(--primary-dark);">建議攝取</div><strong>${sum.dailyTarget} kcal</strong></div>
      </div>
    </div>

    <div class="card">
      <h3 style="margin-top:0;">個人代謝與目標</h3>
      <div class="row-gap" style="margin-bottom:10px;">
        <button class="chip ${p.gender === 'MALE' ? 'active' : ''}" data-gender="MALE">男性</button>
        <button class="chip ${p.gender === 'FEMALE' ? 'active' : ''}" data-gender="FEMALE">女性</button>
      </div>
      <div class="grid-3">
        <div class="field"><label>年齡</label><input id="p-age" type="number" value="${p.age}" /></div>
        <div class="field"><label>身高 (cm)</label><input id="p-height" type="number" step="0.1" value="${p.heightCm}" /></div>
        <div class="field"><label>體重 (kg)</label><input id="p-weight" type="number" step="0.1" value="${p.weightKg}" /></div>
      </div>
      <div class="field">
        <label>每日熱量赤字目標 (kcal，增肌可填負數如 -300)</label>
        <input id="p-deficit" type="number" value="${p.dailyDeficitGoal}" />
      </div>
      <div class="field">
        <label>日常活動量</label>
        <select id="p-activity">
          ${ACTIVITY_LEVELS.map(
            (a) => `<option value="${a.key}" ${p.activityLevel === a.key ? 'selected' : ''}>${a.label} (×${a.multiplier}) - ${a.desc}</option>`
          ).join('')}
        </select>
      </div>
      <button class="btn btn-full" id="save-profile-btn">儲存代謝設定</button>
    </div>

    <div class="card">
      <h3 style="margin-top:0;">體重紀錄</h3>
      <div class="row-gap">
        <input id="quick-weight" type="number" step="0.1" placeholder="今日體重 (kg)" style="flex:1;padding:10px;border:1px solid var(--border);border-radius:10px;" />
        <button class="btn" id="log-weight-btn">記錄</button>
      </div>
      ${store.weights
        .slice(0, 5)
        .map((w) => `<div class="food-row"><span class="muted">${esc(w.date)}</span><strong>${w.weightKg} kg</strong></div>`)
        .join('')}
    </div>

    <div class="card">
      <h3 style="margin-top:0;">Gemini API 設定</h3>
      <div class="muted" style="margin-bottom:8px;">金鑰僅儲存在您的瀏覽器本機。若主模型繁忙或逾時，將自動切換備援模型。</div>
      <div class="row-gap" style="margin-bottom:10px;">
        ${AVAILABLE_MODELS.map(
          (m) => `<button class="chip ${store.preferredModel === m ? 'active' : ''}" data-model="${m}">${m}</button>`
        ).join('')}
      </div>
      <div class="field">
        <label>Gemini API Key</label>
        <input id="api-key-input" type="password" value="${esc(store.apiKey)}" placeholder="貼上 Google AI Studio API Key" />
      </div>
      <button class="btn btn-full" id="save-key-btn">儲存 API Key</button>
    </div>

    <div class="card">
      <h3 style="margin-top:0;">資料備份與還原</h3>
      <div class="row-gap">
        <button class="btn btn-outline" id="export-btn" style="flex:1;">匯出 JSON 備份</button>
        <label class="btn btn-ghost" style="flex:1;">
          匯入 JSON
          <input type="file" id="import-input" accept="application/json" hidden />
        </label>
      </div>
    </div>
  `;

  root.querySelectorAll('[data-gender]').forEach((b) => {
    b.onclick = () => {
      store.profile.gender = b.dataset.gender;
      saveStore();
      render();
    };
  });
  root.querySelector('#save-profile-btn').onclick = () => {
    store.profile.age = Number(root.querySelector('#p-age').value) || 28;
    store.profile.heightCm = Number(root.querySelector('#p-height').value) || 170;
    store.profile.weightKg = Number(root.querySelector('#p-weight').value) || 70;
    store.profile.dailyDeficitGoal = Number(root.querySelector('#p-deficit').value) || 0;
    store.profile.activityLevel = root.querySelector('#p-activity').value;
    saveStore();
    alert('已更新個人設定與每日熱量目標！');
    render();
  };
  root.querySelector('#log-weight-btn').onclick = () => {
    const val = Number(root.querySelector('#quick-weight').value);
    if (!val) return;
    store.weights.unshift({ date: todayStr(), weightKg: val });
    store.profile.weightKg = val;
    saveStore();
    render();
  };
  root.querySelectorAll('[data-model]').forEach((b) => {
    b.onclick = () => {
      store.preferredModel = b.dataset.model;
      saveStore();
      render();
    };
  });
  root.querySelector('#save-key-btn').onclick = () => {
    store.apiKey = root.querySelector('#api-key-input').value.trim();
    saveStore();
    alert('API Key 已儲存至本機瀏覽器！');
  };
  root.querySelector('#export-btn').onclick = () => {
    const blob = new Blob([JSON.stringify(store, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `calorielens-backup-${todayStr()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };
  root.querySelector('#import-input').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        store = { ...store, ...parsed };
        saveStore();
        alert('備份匯入成功！');
        render();
      }
    } catch {
      alert('JSON 格式錯誤，無法匯入。');
    }
  };
}

function showModal(html, bind) {
  const modalRoot = document.getElementById('modal-root');
  modalRoot.innerHTML = `<div class="modal-backdrop"><div class="modal-card">${html}</div></div>`;
  const close = () => (modalRoot.innerHTML = '');
  modalRoot.querySelector('.modal-backdrop').onclick = (e) => {
    if (e.target.classList.contains('modal-backdrop')) close();
  };
  bind(modalRoot, close);
}

function openManualFoodModal(mealType) {
  const mealLabel = MEAL_TYPES.find((m) => m.key === mealType)?.label || '';
  showModal(
    `
    <h3 style="margin-top:0;">新增${mealLabel}</h3>
    <div class="field"><label>食物名稱</label><input id="mf-name" type="text" /></div>
    <div class="field"><label>份量說明</label><input id="mf-serv" type="text" value="1 份" /></div>
    <div class="field"><label>熱量 (kcal)</label><input id="mf-kcal" type="number" /></div>
    <div class="grid-3">
      <div class="field"><label>蛋(g)</label><input id="mf-p" type="number" step="0.1" value="0" /></div>
      <div class="field"><label>碳(g)</label><input id="mf-c" type="number" step="0.1" value="0" /></div>
      <div class="field"><label>脂(g)</label><input id="mf-f" type="number" step="0.1" value="0" /></div>
    </div>
    <div class="row-gap" style="justify-content:flex-end;">
      <button class="btn btn-ghost" id="mf-cancel">取消</button>
      <button class="btn" id="mf-save">加入</button>
    </div>
    `,
    (el, close) => {
      el.querySelector('#mf-cancel').onclick = close;
      el.querySelector('#mf-save').onclick = () => {
        const name = el.querySelector('#mf-name').value.trim();
        const kcal = Number(el.querySelector('#mf-kcal').value);
        if (!name || Number.isNaN(kcal)) return;
        store.foods.unshift({
          id: crypto.randomUUID(),
          date: ui.selectedDate,
          mealType,
          name,
          servingDescription: el.querySelector('#mf-serv').value.trim() || '1 份',
          grams: 0,
          calories: Math.max(0, Math.round(kcal)),
          proteinGrams: Number(el.querySelector('#mf-p').value) || 0,
          carbsGrams: Number(el.querySelector('#mf-c').value) || 0,
          fatGrams: Number(el.querySelector('#mf-f').value) || 0
        });
        saveStore();
        close();
        render();
      };
    }
  );
}

function openEditFoodModal(food) {
  const baseGrams = Number(food.grams) || 0;
  const baseKcal = Number(food.calories) || 0;
  const baseP = Number(food.proteinGrams) || 0;
  const baseC = Number(food.carbsGrams) || 0;
  const baseF = Number(food.fatGrams) || 0;
  let selectedMeal = food.mealType || 'LUNCH';
  let activeMult = 1;

  showModal(
    `
    <h3 style="margin-top:0;">編輯已記錄食物</h3>
    <div class="stat-label" style="margin-bottom:6px;">餐別</div>
    <div class="row-gap" style="margin-bottom:10px;">
      ${MEAL_TYPES.map((m) => `<button class="chip ${selectedMeal === m.key ? 'active' : ''}" data-ef-meal="${m.key}">${m.label}</button>`).join('')}
    </div>
    <div class="field"><label>食物名稱</label><input id="ef-name" type="text" value="${esc(food.name)}" /></div>
    <div class="stat-label" style="margin-bottom:6px;">快速調整份量倍率（依原紀錄等比例換算）</div>
    <div class="row-gap" style="margin-bottom:10px;">
      ${[0.5, 0.75, 1, 1.25, 1.5, 2]
        .map((v) => `<button class="chip ${v === 1 ? 'active' : ''}" data-ef-mult="${v}">${v}x</button>`)
        .join('')}
    </div>
    <div class="grid-2">
      <div class="field"><label>份量說明</label><input id="ef-serv" type="text" value="${esc(food.servingDescription)}" /></div>
      <div class="field">
        <label>克數 (g)${baseGrams > 0 ? ' · 改克數自動換算' : ''}</label>
        <input id="ef-grams" type="number" value="${baseGrams}" />
      </div>
    </div>
    <div class="field"><label>熱量 (kcal)</label><input id="ef-kcal" type="number" value="${baseKcal}" /></div>
    <div class="grid-3">
      <div class="field"><label>蛋(g)</label><input id="ef-p" type="number" step="0.1" value="${baseP}" /></div>
      <div class="field"><label>碳(g)</label><input id="ef-c" type="number" step="0.1" value="${baseC}" /></div>
      <div class="field"><label>脂(g)</label><input id="ef-f" type="number" step="0.1" value="${baseF}" /></div>
    </div>
    <div class="row-gap" style="justify-content:flex-end;">
      <button class="btn btn-ghost" id="ef-cancel">取消</button>
      <button class="btn" id="ef-save">儲存變更</button>
    </div>
    `,
    (el, close) => {
      const applyRatio = (ratio, updateGramsField) => {
        if (updateGramsField && baseGrams > 0) {
          el.querySelector('#ef-grams').value = Math.round(baseGrams * ratio);
        }
        el.querySelector('#ef-kcal').value = Math.round(baseKcal * ratio);
        el.querySelector('#ef-p').value = Math.round(baseP * ratio * 10) / 10;
        el.querySelector('#ef-c').value = Math.round(baseC * ratio * 10) / 10;
        el.querySelector('#ef-f').value = Math.round(baseF * ratio * 10) / 10;
      };

      el.querySelectorAll('[data-ef-meal]').forEach((b) => {
        b.onclick = () => {
          selectedMeal = b.dataset.efMeal;
          el.querySelectorAll('[data-ef-meal]').forEach((x) =>
            x.classList.toggle('active', x.dataset.efMeal === selectedMeal)
          );
        };
      });

      el.querySelectorAll('[data-ef-mult]').forEach((b) => {
        b.onclick = () => {
          activeMult = Number(b.dataset.efMult);
          el.querySelectorAll('[data-ef-mult]').forEach((x) =>
            x.classList.toggle('active', Number(x.dataset.efMult) === activeMult)
          );
          applyRatio(activeMult, true);
          el.querySelector('#ef-serv').value =
            activeMult === 1 ? food.servingDescription : `${food.servingDescription} × ${activeMult}`;
        };
      });

      el.querySelector('#ef-grams').oninput = (e) => {
        const newGrams = Number(e.target.value);
        if (baseGrams > 0 && newGrams >= 0) {
          const ratio = newGrams / baseGrams;
          applyRatio(ratio, false);
          el.querySelector('#ef-serv').value = `${Math.round(newGrams)}g`;
        }
      };

      el.querySelector('#ef-cancel').onclick = close;
      el.querySelector('#ef-save').onclick = () => {
        const name = el.querySelector('#ef-name').value.trim();
        const kcal = Number(el.querySelector('#ef-kcal').value);
        if (!name || Number.isNaN(kcal)) return;
        food.mealType = selectedMeal;
        food.name = name;
        food.servingDescription = el.querySelector('#ef-serv').value.trim() || '1 份';
        food.grams = Math.max(0, Math.round(Number(el.querySelector('#ef-grams').value) || 0));
        food.calories = Math.max(0, Math.round(kcal));
        food.proteinGrams = Math.max(0, Number(el.querySelector('#ef-p').value) || 0);
        food.carbsGrams = Math.max(0, Number(el.querySelector('#ef-c').value) || 0);
        food.fatGrams = Math.max(0, Number(el.querySelector('#ef-f').value) || 0);
        saveStore();
        close();
        render();
      };
    }
  );
}

function openExerciseModal() {
  showModal(
    `
    <h3 style="margin-top:0;">記錄運動</h3>
    <div class="field"><label>運動項目</label><input id="ex-name" type="text" placeholder="例：慢跑、重訓" /></div>
    <div class="grid-2">
      <div class="field"><label>時長（分鐘）</label><input id="ex-min" type="number" value="30" /></div>
      <div class="field"><label>消耗熱量 (kcal)</label><input id="ex-kcal" type="number" /></div>
    </div>
    <div class="row-gap" style="justify-content:flex-end;">
      <button class="btn btn-ghost" id="ex-cancel">取消</button>
      <button class="btn" id="ex-save">儲存</button>
    </div>
    `,
    (el, close) => {
      el.querySelector('#ex-cancel').onclick = close;
      el.querySelector('#ex-save').onclick = () => {
        const name = el.querySelector('#ex-name').value.trim();
        const kcal = Number(el.querySelector('#ex-kcal').value);
        if (!name || Number.isNaN(kcal)) return;
        store.exercises.unshift({
          id: crypto.randomUUID(),
          date: ui.selectedDate,
          name,
          durationMinutes: Number(el.querySelector('#ex-min').value) || 30,
          caloriesBurned: Math.max(0, Math.round(kcal))
        });
        saveStore();
        close();
        render();
      };
    }
  );
}

function openCreateRecipeModal() {
  showModal(
    `
    <h3 style="margin-top:0;">新增記憶食譜</h3>
    <div class="field"><label>食譜名稱</label><input id="rc-name" type="text" /></div>
    <div class="grid-2">
      <div class="field"><label>份量</label><input id="rc-serv" type="text" value="1 份" /></div>
      <div class="field"><label>克數</label><input id="rc-g" type="number" value="0" /></div>
    </div>
    <div class="field"><label>熱量 (kcal)</label><input id="rc-kcal" type="number" /></div>
    <div class="grid-3">
      <div class="field"><label>蛋(g)</label><input id="rc-p" type="number" step="0.1" value="0" /></div>
      <div class="field"><label>碳(g)</label><input id="rc-c" type="number" step="0.1" value="0" /></div>
      <div class="field"><label>脂(g)</label><input id="rc-f" type="number" step="0.1" value="0" /></div>
    </div>
    <div class="field"><label>食材備註（選填）</label><input id="rc-ing" type="text" /></div>
    <div class="row-gap" style="justify-content:flex-end;">
      <button class="btn btn-ghost" id="rc-cancel">取消</button>
      <button class="btn" id="rc-save">儲存</button>
    </div>
    `,
    (el, close) => {
      el.querySelector('#rc-cancel').onclick = close;
      el.querySelector('#rc-save').onclick = () => {
        const name = el.querySelector('#rc-name').value.trim();
        const kcal = Number(el.querySelector('#rc-kcal').value);
        if (!name || Number.isNaN(kcal)) return;
        store.recipes.unshift({
          id: crypto.randomUUID(),
          name,
          servingDescription: el.querySelector('#rc-serv').value.trim() || '1 份',
          grams: Number(el.querySelector('#rc-g').value) || 0,
          calories: Math.max(0, Math.round(kcal)),
          proteinGrams: Number(el.querySelector('#rc-p').value) || 0,
          carbsGrams: Number(el.querySelector('#rc-c').value) || 0,
          fatGrams: Number(el.querySelector('#rc-f').value) || 0,
          ingredientsSummary: el.querySelector('#rc-ing').value.trim()
        });
        saveStore();
        close();
        render();
      };
    }
  );
}

function openUseRecipeModal(recipe) {
  let meal = 'LUNCH';
  let mult = 1;
  const draw = (el, close) => {
    el.innerHTML = `
      <div class="modal-backdrop"><div class="modal-card">
        <h3 style="margin-top:0;">加入「${esc(recipe.name)}」</h3>
        <div class="stat-label" style="margin-bottom:6px;">選擇餐別</div>
        <div class="row-gap" style="margin-bottom:12px;">
          ${MEAL_TYPES.map((m) => `<button class="chip ${meal === m.key ? 'active' : ''}" data-rm="${m.key}">${m.label}</button>`).join('')}
        </div>
        <div class="stat-label" style="margin-bottom:6px;">份量倍率</div>
        <div class="row-gap" style="margin-bottom:12px;">
          ${[0.5, 1, 1.5, 2].map((v) => `<button class="chip ${mult === v ? 'active' : ''}" data-rv="${v}">${v}x</button>`).join('')}
        </div>
        <div style="font-weight:700;color:var(--primary-dark);margin-bottom:14px;">
          預計熱量：${Math.round(recipe.calories * mult)} kcal
        </div>
        <div class="row-gap" style="justify-content:flex-end;">
          <button class="btn btn-ghost" id="ur-cancel">取消</button>
          <button class="btn" id="ur-save">加入</button>
        </div>
      </div></div>`;
    el.querySelectorAll('[data-rm]').forEach((b) => (b.onclick = () => { meal = b.dataset.rm; draw(el, close); }));
    el.querySelectorAll('[data-rv]').forEach((b) => (b.onclick = () => { mult = Number(b.dataset.rv); draw(el, close); }));
    el.querySelector('#ur-cancel').onclick = close;
    el.querySelector('#ur-save').onclick = () => {
      store.foods.unshift({
        id: crypto.randomUUID(),
        date: ui.selectedDate,
        mealType: meal,
        name: recipe.name,
        servingDescription: mult === 1 ? recipe.servingDescription : `${recipe.servingDescription} × ${mult}`,
        grams: Math.round((recipe.grams || 0) * mult),
        calories: Math.round(recipe.calories * mult),
        proteinGrams: Math.round(recipe.proteinGrams * mult * 10) / 10,
        carbsGrams: Math.round(recipe.carbsGrams * mult * 10) / 10,
        fatGrams: Math.round(recipe.fatGrams * mult * 10) / 10
      });
      saveStore();
      close();
      alert(`已加入今日${MEAL_TYPES.find((m) => m.key === meal)?.label}！`);
    };
  };
  const modalRoot = document.getElementById('modal-root');
  draw(modalRoot, () => (modalRoot.innerHTML = ''));
}

function formatLocalDate(dt) {
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function buildDailyTotalsMap() {
  const foodByDate = {};
  const exByDate = {};
  for (const f of store.foods) {
    foodByDate[f.date] = (foodByDate[f.date] || 0) + (Number(f.calories) || 0);
  }
  for (const e of store.exercises) {
    exByDate[e.date] = (exByDate[e.date] || 0) + (Number(e.caloriesBurned) || 0);
  }
  return { foodByDate, exByDate };
}

function buildStatsSeries(range) {
  const { foodByDate, exByDate } = buildDailyTotalsMap();
  const baseSum = calculateSummary(store.profile, [], []);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const points = [];

  if (range === 'weekDaily') {
    const dayOfWeek = (today.getDay() + 6) % 7; // Mon=0 .. Sun=6
    const monday = new Date(today);
    monday.setDate(today.getDate() - dayOfWeek);
    const weekNames = ['一', '二', '三', '四', '五', '六', '日'];
    for (let i = 0; i < 7; i++) {
      const d = new Date(monday);
      d.setDate(monday.getDate() + i);
      const dateStr = formatLocalDate(d);
      const kcal = foodByDate[dateStr] || 0;
      const burned = exByDate[dateStr] || 0;
      points.push({
        label: `週${weekNames[i]}`,
        subLabel: dateStr.slice(5),
        dateStr,
        value: kcal,
        deficit: kcal > 0 ? baseSum.tdee + burned - kcal : 0,
        activeDays: kcal > 0 ? 1 : 0,
        targetRef: baseSum.dailyTarget
      });
    }
  } else if (range === 'monthDaily') {
    const year = today.getFullYear();
    const month = today.getMonth();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    for (let day = 1; day <= daysInMonth; day++) {
      const d = new Date(year, month, day);
      const dateStr = formatLocalDate(d);
      const kcal = foodByDate[dateStr] || 0;
      const burned = exByDate[dateStr] || 0;
      points.push({
        label: day === 1 || day % 5 === 0 || day === daysInMonth ? `${day}` : '',
        subLabel: dateStr,
        dateStr,
        value: kcal,
        deficit: kcal > 0 ? baseSum.tdee + burned - kcal : 0,
        activeDays: kcal > 0 ? 1 : 0,
        targetRef: baseSum.dailyTarget
      });
    }
  } else if (range === 'weeklyTotals') {
    const dayOfWeek = (today.getDay() + 6) % 7;
    const thisMonday = new Date(today);
    thisMonday.setDate(today.getDate() - dayOfWeek);
    for (let w = 7; w >= 0; w--) {
      const start = new Date(thisMonday);
      start.setDate(thisMonday.getDate() - w * 7);
      let total = 0;
      let activeDays = 0;
      let totalDeficit = 0;
      for (let i = 0; i < 7; i++) {
        const d = new Date(start);
        d.setDate(start.getDate() + i);
        const ds = formatLocalDate(d);
        const k = foodByDate[ds] || 0;
        const b = exByDate[ds] || 0;
        if (k > 0) {
          total += k;
          activeDays += 1;
          totalDeficit += baseSum.tdee + b - k;
        }
      }
      const startStr = formatLocalDate(start);
      points.push({
        label: w === 0 ? '本週' : `${startStr.slice(5)}`,
        subLabel: `${startStr} 起 7 日`,
        dateStr: startStr,
        value: total,
        deficit: totalDeficit,
        activeDays,
        targetRef: baseSum.dailyTarget * 7
      });
    }
  } else {
    for (let m = 5; m >= 0; m--) {
      const dt = new Date(today.getFullYear(), today.getMonth() - m, 1);
      const ym = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
      const daysInM = new Date(dt.getFullYear(), dt.getMonth() + 1, 0).getDate();
      let total = 0;
      let activeDays = 0;
      let totalDeficit = 0;
      for (let day = 1; day <= daysInM; day++) {
        const ds = `${ym}-${String(day).padStart(2, '0')}`;
        const k = foodByDate[ds] || 0;
        const b = exByDate[ds] || 0;
        if (k > 0) {
          total += k;
          activeDays += 1;
          totalDeficit += baseSum.tdee + b - k;
        }
      }
      points.push({
        label: `${dt.getMonth() + 1}月`,
        subLabel: ym,
        dateStr: `${ym}-01`,
        value: total,
        deficit: totalDeficit,
        activeDays,
        targetRef: baseSum.dailyTarget * daysInM
      });
    }
  }

  return { points, baseSum };
}

function renderBarChartSvg(points, targetRef, selectedIdx) {
  const W = 560;
  const H = 210;
  const pad = { top: 18, right: 14, bottom: 28, left: 46 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const maxVal = Math.max(targetRef || 0, ...points.map((p) => p.value), 500);
  const yMax = Math.ceil(maxVal / 500) * 500;
  const barStep = plotW / Math.max(1, points.length);
  const barW = Math.max(6, Math.min(34, barStep * 0.62));

  const gridLines = [0, 0.25, 0.5, 0.75, 1].map((r) => {
    const val = Math.round(yMax * r);
    const y = pad.top + plotH * (1 - r);
    return `
      <line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#e2e8f0" stroke-width="1"/>
      <text x="${pad.left - 6}" y="${y + 4}" text-anchor="end" font-size="10" fill="#64748b">${val}</text>
    `;
  });

  const targetY = targetRef ? pad.top + plotH * (1 - Math.min(1, targetRef / yMax)) : null;
  const targetLine = targetY !== null
    ? `<line x1="${pad.left}" y1="${targetY}" x2="${W - pad.right}" y2="${targetY}" stroke="#f59e0b" stroke-width="1.5" stroke-dasharray="5 4"/>`
    : '';

  const bars = points.map((p, idx) => {
    const h = (p.value / yMax) * plotH;
    const x = pad.left + idx * barStep + (barStep - barW) / 2;
    const y = pad.top + plotH - h;
    const isSelected = selectedIdx === idx;
    const overTarget = targetRef && p.value > targetRef;
    const fill = isSelected ? '#0f766e' : overTarget ? '#ef4444' : '#0d9488';
    return `
      <g class="chart-hit" data-idx="${idx}" style="cursor:pointer;">
        <rect x="${x}" y="${pad.top}" width="${barW}" height="${plotH}" fill="transparent"/>
        <rect x="${x}" y="${y}" width="${barW}" height="${Math.max(0, h)}" rx="4" fill="${fill}" opacity="${p.value > 0 ? 1 : 0.2}"/>
        ${p.label ? `<text x="${x + barW / 2}" y="${H - 8}" text-anchor="middle" font-size="10" fill="#64748b">${esc(p.label)}</text>` : ''}
      </g>
    `;
  });

  return `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}">
      ${gridLines.join('')}
      ${targetLine}
      ${bars.join('')}
    </svg>
  `;
}

function renderLineChartSvg(points, targetRef, selectedIdx) {
  const W = 560;
  const H = 210;
  const pad = { top: 18, right: 14, bottom: 28, left: 46 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const maxVal = Math.max(targetRef || 0, ...points.map((p) => p.value), 500);
  const yMax = Math.ceil(maxVal / 500) * 500;
  const stepX = points.length > 1 ? plotW / (points.length - 1) : plotW / 2;

  const gridLines = [0, 0.25, 0.5, 0.75, 1].map((r) => {
    const val = Math.round(yMax * r);
    const y = pad.top + plotH * (1 - r);
    return `
      <line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#e2e8f0" stroke-width="1"/>
      <text x="${pad.left - 6}" y="${y + 4}" text-anchor="end" font-size="10" fill="#64748b">${val}</text>
    `;
  });

  const coords = points.map((p, idx) => {
    const x = points.length > 1 ? pad.left + idx * stepX : pad.left + plotW / 2;
    const y = pad.top + plotH * (1 - p.value / yMax);
    return { x, y, p, idx };
  });

  const polylinePts = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const areaPts = coords.length
    ? `${coords[0].x.toFixed(1)},${pad.top + plotH} ${polylinePts} ${coords[coords.length - 1].x.toFixed(1)},${pad.top + plotH}`
    : '';

  const targetY = targetRef ? pad.top + plotH * (1 - Math.min(1, targetRef / yMax)) : null;
  const targetLine = targetY !== null
    ? `<line x1="${pad.left}" y1="${targetY}" x2="${W - pad.right}" y2="${targetY}" stroke="#f59e0b" stroke-width="1.5" stroke-dasharray="5 4"/>`
    : '';

  const dots = coords.map(({ x, y, p, idx }) => {
    const isSel = selectedIdx === idx;
    return `
      <g class="chart-hit" data-idx="${idx}" style="cursor:pointer;">
        <circle cx="${x}" cy="${y}" r="12" fill="transparent"/>
        <circle cx="${x}" cy="${y}" r="${isSel ? 5.5 : 3.5}" fill="${isSel ? '#0f766e' : '#0d9488'}" stroke="#fff" stroke-width="1.5"/>
        ${p.label ? `<text x="${x}" y="${H - 8}" text-anchor="middle" font-size="10" fill="#64748b">${esc(p.label)}</text>` : ''}
      </g>
    `;
  });

  return `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}">
      ${gridLines.join('')}
      ${targetLine}
      ${areaPts ? `<polygon points="${areaPts}" fill="#0d9488" opacity="0.12"/>` : ''}
      ${polylinePts ? `<polyline points="${polylinePts}" fill="none" stroke="#0d9488" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>` : ''}
      ${dots.join('')}
    </svg>
  `;
}

function renderStats(root) {
  const { points } = buildStatsSeries(ui.statsRange);
  const totalKcal = points.reduce((s, p) => s + p.value, 0);
  const totalActiveDays = points.reduce((s, p) => s + p.activeDays, 0);
  const totalDeficit = points.reduce((s, p) => s + p.deficit, 0);
  const avgDaily = totalActiveDays > 0 ? Math.round(totalKcal / totalActiveDays) : 0;
  const targetRef = points[0]?.targetRef || 0;
  const selected = ui.statsSelectedIdx !== null ? points[ui.statsSelectedIdx] : null;
  const isDailyRange = ui.statsRange === 'weekDaily' || ui.statsRange === 'monthDaily';

  const rangeTabs = [
    { key: 'weekDaily', label: '本週每日' },
    { key: 'monthDaily', label: '本月每日' },
    { key: 'weeklyTotals', label: '前幾週總計' },
    { key: 'monthlyTotals', label: '各月總計' }
  ];

  const chartTabs = [
    { key: 'both', label: '長條 + 折線' },
    { key: 'bar', label: '只看長條圖' },
    { key: 'line', label: '只看折線圖' }
  ];

  root.innerHTML = `
    <div class="card">
      <div class="row-between">
        <div>
          <h2 style="margin:0;">熱量統計與趨勢</h2>
          <div class="muted">可點擊圖表長條/節點查看數值；點擊每日明細可直接補記過去資料</div>
        </div>
      </div>
      <div class="row-gap" style="margin-top:12px;">
        ${rangeTabs.map((t) => `<button class="chip ${ui.statsRange === t.key ? 'active' : ''}" data-srange="${t.key}">${t.label}</button>`).join('')}
      </div>
      <div class="row-gap" style="margin-top:8px;">
        ${chartTabs.map((c) => `<button class="chip ${ui.statsChartType === c.key ? 'active' : ''}" data-schart="${c.key}">${c.label}</button>`).join('')}
      </div>
    </div>

    <div class="card" style="background:var(--primary-light);color:var(--primary-dark);">
      <div class="grid-3" style="text-align:center;">
        <div><div class="stat-label" style="color:var(--primary-dark);">區間總攝取</div><strong>${totalKcal.toLocaleString()} kcal</strong></div>
        <div><div class="stat-label" style="color:var(--primary-dark);">有紀錄日均</div><strong>${avgDaily.toLocaleString()} kcal</strong></div>
        <div><div class="stat-label" style="color:var(--primary-dark);">累積赤字 (${totalActiveDays}天)</div><strong>${totalDeficit >= 0 ? `+${totalDeficit.toLocaleString()}` : totalDeficit.toLocaleString()} kcal</strong></div>
      </div>
    </div>

    ${
      selected
        ? `
      <div class="alert success">
        <strong>${esc(selected.subLabel)}</strong>：攝取 <strong>${selected.value.toLocaleString()} kcal</strong>
        ${selected.activeDays > 0 ? ` · 日均 ${Math.round(selected.value / selected.activeDays)} kcal · 赤字 ${selected.deficit} kcal` : '（尚無紀錄）'}
      </div>
    `
        : ''
    }

    ${
      ui.statsChartType === 'both' || ui.statsChartType === 'bar'
        ? `
      <div class="card">
        <strong>長條圖（Bar Chart）</strong>
        <div class="chart-legend">
          <span><span class="legend-dot" style="background:#0d9488;"></span>目標內</span>
          <span><span class="legend-dot" style="background:#ef4444;"></span>超出目標</span>
          <span><span class="legend-dot" style="background:#f59e0b;"></span>目標參考線 (${targetRef.toLocaleString()} kcal)</span>
        </div>
        <div class="chart-box">${renderBarChartSvg(points, targetRef, ui.statsSelectedIdx)}</div>
      </div>
    `
        : ''
    }

    ${
      ui.statsChartType === 'both' || ui.statsChartType === 'line'
        ? `
      <div class="card">
        <strong>折線圖（Line Chart）</strong>
        <div class="chart-legend">
          <span><span class="legend-dot" style="background:#0d9488;"></span>攝取趨勢</span>
          <span><span class="legend-dot" style="background:#f59e0b;"></span>目標參考線 (${targetRef.toLocaleString()} kcal)</span>
        </div>
        <div class="chart-box">${renderLineChartSvg(points, targetRef, ui.statsSelectedIdx)}</div>
      </div>
    `
        : ''
    }

    <div class="card">
      <strong>區間明細${isDailyRange ? '（點擊日期可前往補記/查看）' : ''}</strong>
      ${points
        .slice()
        .reverse()
        .map(
          (p) => `
          <div class="food-row stats-row" data-jump-date="${isDailyRange ? p.dateStr : ''}">
            <div>
              <strong>${esc(p.subLabel)}</strong>
              <div class="food-meta">${p.activeDays > 0 ? `有紀錄 ${p.activeDays} 天 · 赤字 ${p.deficit} kcal` : '尚無紀錄'}</div>
            </div>
            <strong>${p.value.toLocaleString()} kcal</strong>
          </div>
        `
        )
        .join('')}
    </div>
  `;

  root.querySelectorAll('[data-srange]').forEach((b) => {
    b.onclick = () => {
      ui.statsRange = b.dataset.srange;
      ui.statsSelectedIdx = null;
      render();
    };
  });
  root.querySelectorAll('[data-schart]').forEach((b) => {
    b.onclick = () => {
      ui.statsChartType = b.dataset.schart;
      render();
    };
  });
  root.querySelectorAll('.chart-hit').forEach((el) => {
    el.onclick = () => {
      const idx = Number(el.dataset.idx);
      ui.statsSelectedIdx = ui.statsSelectedIdx === idx ? null : idx;
      render();
    };
  });
  root.querySelectorAll('[data-jump-date]').forEach((el) => {
    const ds = el.dataset.jumpDate;
    if (!ds) return;
    el.onclick = () => {
      ui.selectedDate = ds;
      ui.tab = 'dashboard';
      render();
    };
  });
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.onclick = () => {
    ui.tab = btn.dataset.tab;
    ui.errorMessage = '';
    ui.bannerMessage = '';
    render();
  };
});

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

render();
