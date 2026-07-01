const express = require('express');
const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

dotenv.config();

// Ensure fetch exists in older Node versions (Node 18+ has global fetch)
let fetchFn = global.fetch;
if (!fetchFn) {
  fetchFn = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
}


const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const knowledgeBase = JSON.parse(fs.readFileSync(path.join(__dirname, 'knowledge-base.json'), 'utf8'));
const SYSTEM_PROMPT = `You are Agri Bot, an advanced agriculture assistant. Use the supplied local agriculture knowledge base for crop and disease facts. Help with crop selection, soil health, sowing, irrigation, fertilizer, pest control, climate advice, disease diagnosis, farm planning, and government schemes. Give practical, safe, and concise suggestions. If the user asks about a specific region, mention that local conditions and regulations can vary.`;
const groqApiKey = process.env.GROQ_API_KEY || process.env.OPENAI_API_KEY;
const provider = process.env.GROQ_API_KEY ? 'groq' : 'openai';
const model = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';

function detectLanguage(text) {
  if (/[அ-௿]/.test(text)) return 'ta';
  if (/[ऀ-ॿ]/.test(text)) return 'hi';
  if (/[áéíóúñ¿¡]/i.test(text)) return 'es';
  if (/[àâäéèêëîïôöùûüç]/i.test(text)) return 'fr';
  return 'en';
}

function buildKnowledgeContext(message) {
  const lower = message.toLowerCase();
  const matchingCrop = Object.keys(knowledgeBase.crops).find((crop) => lower.includes(crop));
  const matchingDisease = Object.keys(knowledgeBase.diseases).find((disease) => lower.includes(disease));

  let context = '';
  if (matchingCrop) {
    context += `Crop info: ${knowledgeBase.crops[matchingCrop].summary}\n`;
  }
  if (matchingDisease) {
    context += `Disease info: ${knowledgeBase.diseases[matchingDisease].summary}\n`;
  }
  return context;
}

function decodeXmlEntities(value = '') {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseGoogleNewsRss(xml) {
  return [...xml.matchAll(/<item>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>[\s\S]*?<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>[\s\S]*?<source[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/source>[\s\S]*?<\/item>/g)]
    .slice(0, 5)
    .map((match) => ({
      title: decodeXmlEntities(match[1].trim()),
      url: decodeXmlEntities(match[2].trim()),
      source: decodeXmlEntities(match[3].trim() || 'Google News')
    }));
}

function isAgricultureNews(item) {
  const text = `${item.title || ''} ${item.description || ''} ${item.source || ''}`.toLowerCase();
  return /\b(agri|agriculture|farm|farmer|farming|crop|crops|soil|irrigation|harvest|mandi|paddy|rice|wheat|monsoon|fertili[sz]er|seed|livestock|dairy)\b/.test(text);
}

app.get('/api/news', async (req, res) => {
  try {
    const apiKey = process.env.NEWS_API_KEY;
    let news = [];

    if (apiKey) {
      const response = await fetchFn(`https://newsdata.io/api/1/news?apikey=${encodeURIComponent(apiKey)}&q=agriculture%20india&country=in&language=en`);
      const data = await response.json();

      if (!response.ok || data.status !== 'success') {
        throw new Error(data.message || 'News provider request failed');
      }

      news = (data.results || [])
        .map((item) => ({
          title: item.title || 'No title',
          description: item.description || '',
          url: item.link || '#',
          source: item.source_id || item.creator?.[0] || 'NewsData.io'
        }))
        .filter(isAgricultureNews)
        .slice(0, 5)
        .map(({ title, url, source }) => ({ title, url, source }));
    }

    if (news.length < 5) {
      const rssResponse = await fetchFn('https://news.google.com/rss/search?q=agriculture%20india&hl=en-IN&gl=IN&ceid=IN:en');
      const rssText = await rssResponse.text();
      if (!rssResponse.ok) throw new Error('Google News RSS request failed');
      const existingUrls = new Set(news.map((item) => item.url));
      const rssNews = parseGoogleNewsRss(rssText).filter((item) => !existingUrls.has(item.url));
      news = [...news, ...rssNews].slice(0, 5);
    }

    res.json({ news, debug: { provider: apiKey ? 'newsdata.io' : 'rss-google' } });
  } catch (error) {
    console.error('[/api/news] failed:', error);
    res.json({
      news: [
        { title: 'Agriculture market update', url: '#', source: 'Local' },
        { title: 'Weather conditions favor early sowing', url: '#', source: 'Local' },
        { title: 'New soil care practices for farmers', url: '#', source: 'Local' }
      ],
      debug: {
        error: error?.message || String(error)
      }
    });
  }
});

// Keep only the last N turns to avoid exceeding Groq token limits
const MAX_HISTORY_TURNS = 10; // 10 user+assistant pairs = 20 messages

app.post('/api/chat', async (req, res) => {
  const { message, history = [], language: requestedLanguage } = req.body || {};

  if (!message || typeof message !== 'string') {
    return res.status(400).json({ error: 'A message is required.' });
  }

  const apiKey = groqApiKey;
  if (!apiKey) {
    return res.status(500).json({ error: 'API key is missing. Add GROQ_API_KEY to the .env file and restart the server.' });
  }

  const language = requestedLanguage || detectLanguage(message);
  const knowledgeContext = buildKnowledgeContext(message);

  // Trim history to the last MAX_HISTORY_TURNS pairs to stay within token limits
  const trimmedHistory = history.slice(-(MAX_HISTORY_TURNS * 2));

  // Build a user message that includes language + knowledge context
  const userContent = [
    knowledgeContext ? `[Knowledge context]\n${knowledgeContext}` : '',
    `[User language: ${language}] Respond in that language when appropriate.`,
    message
  ].filter(Boolean).join('\n');

  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...trimmedHistory,
    { role: 'user', content: userContent }
  ];

  const apiUrl = provider === 'groq'
    ? 'https://api.groq.com/openai/v1/chat/completions'
    : 'https://api.openai.com/v1/chat/completions';

  try {
    const response = await fetchFn(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        temperature: 0.7,
        max_tokens: 1024,
        messages
      })
    });

    const data = await response.json();

    if (!response.ok) {
      console.error('[/api/chat] API error:', JSON.stringify(data, null, 2));
      const errMsg = data.error?.message || `API request failed with status ${response.status}`;
      return res.status(response.status).json({ error: errMsg });
    }

    const reply = data.choices?.[0]?.message?.content?.trim() || 'I am unable to respond right now.';
    // Return the assistant message so the client can push it to history accurately
    res.json({ reply, historyEntry: { role: 'assistant', content: reply } });
  } catch (error) {
    console.error('[/api/chat] Network error:', error);
    res.status(500).json({ error: 'Failed to reach the AI service. Check your internet connection and API key.' });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Agriculture bot running on http://localhost:${PORT}`);
});
