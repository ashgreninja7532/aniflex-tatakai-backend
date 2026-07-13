import { Hono } from 'hono';

const anilistRouter = new Hono();

// 🛠️ FIX: Vercel Edge Caching Middleware
// Applies to EVERY route inside the anilistRouter automatically!
anilistRouter.use('*', async (c, next) => {
  await next();
  
  // Only cache successful responses (HTTP 200 OK)
  if (c.res.status === 200) {
    // s-maxage=3600 : Cache on Vercel's global servers for 1 hour.
    // stale-while-revalidate=86400 : If AniList is slow/down, serve the old cache for up to 24 hours while Vercel retries in the background!
    c.header('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
  }
});

const ANILIST_URL = 'https://graphql.anilist.co';

// ==========================================
// GRAPHQL QUERIES (Updated to extraLarge & No Hentai)
// ==========================================

const SEARCH_QUERY = `
query ($id: Int, $page: Int, $perPage: Int, $search: String) {
  Page (page: $page, perPage: $perPage) {
    media (id: $id, search: $search, type: ANIME, isAdult: false) { 
      id title { romaji english native } coverImage { extraLarge } bannerImage description episodes status averageScore genres seasonYear format
    }
  }
}`;

const INFO_QUERY = `
query ($id: Int) {
  Media(id: $id, type: ANIME, isAdult: false) {
    id title { romaji english native } coverImage { extraLarge } bannerImage description episodes status averageScore genres seasonYear season format
    startDate { year month day } endDate { year month day }
    studios { edges { node { name isAnimationStudio } } }
    characters(sort: ROLE) {
      edges {
        role
        node { name { full } }
        voiceActors(language: JAPANESE, sort: RELEVANCE) { name { full } image { large } } 
      }
    }
    staff { edges { role node { name { full } image { large } } } }
    relations {
      edges {
        relationType
        node { id title { romaji english native } format type status isAdult coverImage { extraLarge } }
      }
    }
  }
}`;

const ADVANCED_SEARCH_QUERY = `
query (
  $id: Int, $page: Int, $perPage: Int, $search: String,
  $type: MediaType, $format: MediaFormat, $sort: [MediaSort],
  $genres: [String], $year: Int, $status: MediaStatus,
  $season: MediaSeason, $countryOfOrigin: CountryCode
) {
  Page (page: $page, perPage: $perPage) {
    pageInfo { total currentPage lastPage hasNextPage perPage }
    media (
      id: $id, search: $search, type: $type, format: $format,
      sort: $sort, genre_in: $genres, seasonYear: $year,
      status: $status, season: $season, countryOfOrigin: $countryOfOrigin,
      isAdult: false 
    ) {
      id title { romaji english native } coverImage { extraLarge } bannerImage format status episodes seasonYear averageScore genres
    }
  }
}`;

const RECENT_EPISODES_QUERY = `
query($page: Int, $perPage: Int, $airingAt_lesser: Int) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { total currentPage lastPage hasNextPage perPage }
    airingSchedules(airingAt_lesser: $airingAt_lesser, sort: TIME_DESC) {
      id episode airingAt
      media { id title { romaji english native } coverImage { extraLarge } format status isAdult }
    }
  }
}`;

const GENRES_QUERY = `query { GenreCollection }`;

const SCHEDULE_QUERY = `
query($start: Int, $end: Int, $page: Int) {
  Page(page: $page, perPage: 100) {
    airingSchedules(airingAt_greater: $start, airingAt_lesser: $end, sort: TIME) {
      id episode airingAt
      media { id title { romaji english native } coverImage { extraLarge } isAdult format status }
    }
  }
}`;

// ==========================================
// HELPER FUNCTION
// ==========================================

const fetchAnilist = async (query: string, variables: any = {}) => {
  const response = await fetch(ANILIST_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ query, variables })
  });
  if (!response.ok) throw new Error("AniList API Error");
  return response.json();
};

// Helper to fetch malId with Primary (Kryzox) and Secondary (MALSync) fallbacks
const fetchMalId = async (anilistId: number) => {
  try {
    // 1. Primary API: Kryzox
    const kryzoxRes = await fetch(`https://api.kryzox.xyz/anime/mapping/ani/${anilistId}`);
    if (kryzoxRes.ok) {
      const kryzoxData = await kryzoxRes.json();
      if (kryzoxData && kryzoxData.malId) return Number(kryzoxData.malId);
    }
  } catch (e) {} // Silently fallback

  try {
    // 2. Secondary API: MALSync
    const malsyncRes = await fetch(`https://api.malsync.moe/mal/anime/anilist:${anilistId}`);
    if (malsyncRes.ok) {
      const malsyncData = await malsyncRes.json();
      if (malsyncData && malsyncData.malId) return Number(malsyncData.malId);
    }
  } catch (e) {}

  return null; // Return null if both fail
};

// ==========================================
// ROUTES
// ==========================================

// 1. Basic Search
anilistRouter.get('/search', async (c) => {
  const query = c.req.query('q');
  // 🛠️ FIX: Extract the page from the URL, default to 1
  const page = c.req.query('page') || "1"; 
  if (!query) return c.json({ error: "Query 'q' is required" }, 400);

  try {
    // 🛠️ FIX: Pass parseInt(page) to the AniList fetcher instead of hardcoding 1
    const data: any = await fetchAnilist(SEARCH_QUERY, { search: query, page: parseInt(page), perPage: 20 });
    return c.json(data.data.Page.media);
  } catch (err) {
    return c.json({ error: "AniList Search Failed" }, 500);
  }
});

// 2. Info (with Relations & Safe Filtering)
anilistRouter.get('/info/:id', async (c) => {
  const id = c.req.param('id');
  try {
    const data: any = await fetchAnilist(INFO_QUERY, { id: parseInt(id) });
    const media = data.data?.Media;
    
    // If it's an 18+ ID, AniList returns null because we added isAdult: false
    if (!media) return c.json({ error: "Not Found or Content Restricted" }, 404);

    const formatAiringDate = (dateObj: any) => dateObj.year ? `${dateObj.year}-${String(dateObj.month || 1).padStart(2, '0')}-${String(dateObj.day || 1).padStart(2, '0')}` : null;

    const studios: string[] = [];
    const producers: string[] = [];
    media.studios?.edges?.forEach((edge: any) => edge.node.isAnimationStudio ? studios.push(edge.node.name) : producers.push(edge.node.name));

    const targetStaffRoles = ["Original Creator", "Original Story", "Director", "Assistant Director", "Character Design"];
    const staff = media.staff?.edges?.filter((edge: any) => targetStaffRoles.some(targetRole => edge.role.includes(targetRole)))
      .map((edge: any) => ({ name: edge.node.name.full, role: edge.role, image: edge.node.image.large })) || [];

    const voiceActors = media.characters?.edges?.filter((edge: any) => edge.role === 'MAIN')
      .flatMap((edge: any) => {
        const va = edge.voiceActors?.[0];
        if (!va) return [];
        return [{ characterName: edge.node.name.full, vaName: va.name.full, vaImage: va.image.large }];
      }) || [];

    // Format Relations AND filter out any 18+ related works (like adult doujins/ovas)
    const relations = media.relations?.edges?.filter((edge: any) => edge.node.isAdult === false).map((edge: any) => ({
      relationType: edge.relationType,
      id: edge.node.id,
      title: edge.node.title,
      format: edge.node.format,
      type: edge.node.type, 
      status: edge.node.status,
      coverImage: edge.node.coverImage?.extraLarge // High quality
    })) || [];
    const malId = await fetchMalId(media.id);
    return c.json({
      id: media.id,
      malId: malId, 
      title: media.title,
      coverImage: media.coverImage,
      bannerImage: media.bannerImage,
      description: media.description,
      episodes: media.episodes,
      status: media.status,
      averageScore: media.averageScore,
      genres: media.genres,
      seasonYear: media.seasonYear,
      format: media.format,
      startDate: formatAiringDate(media.startDate),
      endDate: formatAiringDate(media.endDate),
      studios, producers, staff, mainVoiceActors: voiceActors, 
      relations 
    });
  } catch (err) {
    return c.json({ error: "AniList Info Failed" }, 500);
  }
});

// 3. Advanced Search
anilistRouter.get('/advanced-search', async (c) => {
  const { query, type, page, perPage, format, sort, genres, id, year, status, season, countryOfOrigin } = c.req.query();

  const variables: any = {
    page: page ? parseInt(page) : 1,
    perPage: perPage ? parseInt(perPage) : 20,
    type: type || "ANIME", 
  };

  if (query) variables.search = query;
  if (format) variables.format = format;
  if (sort) variables.sort = sort.includes(',') ? sort.split(',') : [sort];
  if (genres) variables.genres = genres.includes(',') ? genres.split(',') : [genres];
  if (id) variables.id = parseInt(id);
  if (year) variables.year = parseInt(year);
  if (status) variables.status = status;
  if (season) variables.season = season;
  if (countryOfOrigin) variables.countryOfOrigin = countryOfOrigin;

  try {
    const data: any = await fetchAnilist(ADVANCED_SEARCH_QUERY, variables);
    return c.json(data.data.Page);
  } catch (err) {
    return c.json({ error: "Advanced Search Failed" }, 500);
  }
});

// 4. Trending Anime
anilistRouter.get('/trending', async (c) => {
  const page = c.req.query('page') || "1";
  const perPage = c.req.query('perPage') || "20";
  try {
    const data: any = await fetchAnilist(ADVANCED_SEARCH_QUERY, { type: "ANIME", sort: ["TRENDING_DESC"], page: parseInt(page), perPage: parseInt(perPage) });
    return c.json(data.data.Page);
  } catch (err) {
    return c.json({ error: "Trending Fetch Failed" }, 500);
  }
});

// 5. Popular Anime
anilistRouter.get('/popular', async (c) => {
  const page = c.req.query('page') || "1";
  const perPage = c.req.query('perPage') || "20";
  try {
    const data: any = await fetchAnilist(ADVANCED_SEARCH_QUERY, { type: "ANIME", sort: ["POPULARITY_DESC"], page: parseInt(page), perPage: parseInt(perPage) });
    return c.json(data.data.Page);
  } catch (err) {
    return c.json({ error: "Popular Fetch Failed" }, 500);
  }
});

// 6. Genres
anilistRouter.get('/genre', async (c) => {
  const genre = c.req.query('genre');
  const page = c.req.query('page') || "1";

  try {
    if (genre) {
      const data: any = await fetchAnilist(ADVANCED_SEARCH_QUERY, { type: "ANIME", genres: [genre], sort: ["TRENDING_DESC"], page: parseInt(page), perPage: 20 });
      return c.json(data.data.Page);
    } 
    
    const data: any = await fetchAnilist(GENRES_QUERY);
    const allGenres: string[] = data.data.GenreCollection;
    
    // Completely remove 'Hentai' from the genres list so users can't even tap it
    const safeGenres = allGenres.filter(g => g !== 'Hentai');
    
    return c.json(safeGenres);
  } catch (err) {
    return c.json({ error: "Genre Fetch Failed" }, 500);
  }
});

// 7. Recent Episodes
anilistRouter.get('/recent-episodes', async (c) => {
  const page = c.req.query('page') || "1";
  const perPage = c.req.query('perPage') || "20";
  const currentTimestamp = Math.floor(Date.now() / 1000);

  try {
    const data: any = await fetchAnilist(RECENT_EPISODES_QUERY, { page: parseInt(page), perPage: parseInt(perPage), airingAt_lesser: currentTimestamp });
    
    // AniList's airingSchedules doesn't accept the isAdult argument directly, 
    // so we filter them out right here in the code before sending to the app!
    const safeEpisodes = data.data.Page.airingSchedules.filter((item: any) => item.media.isAdult === false);
    
    // Replace the raw list with the safe list
    data.data.Page.airingSchedules = safeEpisodes;

    return c.json(data.data.Page);
  } catch (err) {
    return c.json({ error: "Recent Episodes Fetch Failed" }, 500);
  }
});

// 8. Airing Schedule (By Date Range)
anilistRouter.get('/schedule', async (c) => {
  const start = c.req.query('start');
  const end = c.req.query('end');
  if (!start || !end) return c.json({ error: "start and end timestamps required" }, 400);

  try {
    // Fetch up to 100 episodes airing within this time frame (plenty for a single day)
    const data: any = await fetchAnilist(SCHEDULE_QUERY, { start: parseInt(start), end: parseInt(end), page: 1 });
    
    // Filter out 18+ content safely
    const safeEpisodes = data.data.Page.airingSchedules.filter((item: any) => item.media.isAdult === false);
    
    return c.json(safeEpisodes);
  } catch (err) {
    return c.json({ error: "Schedule Fetch Failed" }, 500);
  }
});

// 9. NEW: Unified Episode Sources Endpoint (Backend fetches all options)
anilistRouter.get('/episodeSources/:anilistId/:episodeNum', async (c) => {
    const anilistId = parseInt(c.req.param('anilistId'));
    const episodeNum = parseInt(c.req.param('episodeNum'));
    const malId = parseInt(c.req.query('malId') || '0');

    if (isNaN(anilistId) || isNaN(episodeNum)) {
        return c.json({ error: "Invalid anilistId or episodeNum" }, 400);
    }

    const responseData: any = {
        hardsub1: { available: false, error: null },
        softsub: { available: false, error: null },
        dub: { available: false, error: null },
        hardsub2: { available: false, error: null },
        malId: malId,
    };

    // 🛠️ FIX: Added standard User-Agent to bypass Bot Protection!
    const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

    // Concurrently fetch from all providers
    await Promise.all([
      
   // ------------------------------------
        // 1. HARD SUB 1 (AniLight)
        // ------------------------------------
        (async () => {
            try {
                // 🛠️ FIX: We must tell the API that we are the AniLight frontend website!
                const anilightHeaders = {
                    'User-Agent': USER_AGENT,
                    'Accept': 'application/json',
                    'Origin': 'https://anilight.live',
                    'Referer': 'https://anilight.live/'
                };

                // Step 1: Check if exists and get slug
                const existsRes = await fetch(`https://api.anilight.live/api/anime/check-exists?anilistId=${anilistId}`, { headers: anilightHeaders });
                if (!existsRes.ok) throw new Error(`Step 1 Failed: HTTP ${existsRes.status}`);
                const existsData = await existsRes.json();
                
                if (existsData.exists && existsData.slug) {
                    const slug = existsData.slug;

                    // Step 2: Get the AniLight ID using the slug
                    const watchRes = await fetch(`https://api.anilight.live/api/watch/${slug}`, { headers: anilightHeaders });
                    if (!watchRes.ok) throw new Error(`Step 2 Failed: HTTP ${watchRes.status}`);
                    const watchData = await watchRes.json();

                    if (watchData.id) {
                        const anilightId = watchData.id;

                        // Step 3: Fetch the actual m3u8 sources
                        const sourcesRes = await fetch(
                            `https://api.anilight.live/api/sources?id=${anilightId}&epNum=${episodeNum}&type=sub&providerId=near`, 
                            { headers: anilightHeaders }
                        );
                        if (!sourcesRes.ok) throw new Error(`Step 3 Failed: HTTP ${sourcesRes.status}`);
                        const sourcesData = await sourcesRes.json();

                        if (sourcesData.sources?.length > 0) {
                            responseData.hardsub1 = {
                                available: true,
                                qualities: sourcesData.sources.map((s: any) => ({ quality: s.quality || 'Auto', url: s.url })),
                                headers: {} // No special playback headers needed for AniLight!
                            };
                        } else {
                            responseData.hardsub1.error = "No sources array found";
                        }
                    } else { responseData.hardsub1.error = "AniLight ID not found in watch data"; }
                } else { responseData.hardsub1.error = "Anime does not exist on AniLight"; }
            } catch (e: any) { responseData.hardsub1.error = e.message; }
        })(),
      
        // ------------------------------------
        // 2. SOFT SUB (Just4Anime Jin)
        // ------------------------------------
        (async () => {
            try {
                const res = await fetch(
                    `https://api.just4anime.online/api/v1/meta/sources/${anilistId}?provider=jin&num=${episodeNum}&type=sub`,
                    { headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json' } }
                );
                if (res.ok) {
                    const data = await res.json();
                    if (data.data?.sources?.length > 0) {
                        
                        // 🛠️ FIX: Smartly find the English subtitle track
                        let subUrl = null;
                        if (data.data.subtitles?.length > 0) {
                            const engSub = data.data.subtitles.find((sub: any) => sub.lang === 'English' || sub.language === 'English');
                            subUrl = engSub ? engSub.url : data.data.subtitles[0].url;
                        }

                        responseData.softsub = {
                            available: true,
                            m3u8Url: data.data.sources[0].url,
                            subtitleUrl: subUrl,
                            headers: { 'Origin': 'https://megaplay.buzz', 'Referer': 'https://megaplay.buzz/' }
                        };
                    } else { responseData.softsub.error = "No sources array found"; }
                } else { responseData.softsub.error = `HTTP ${res.status}`; }
            } catch (e: any) { responseData.softsub.error = e.message; }
        })(),

        // ------------------------------------
        // 3. DUB (Just4Anime Jin)
        // ------------------------------------
        (async () => {
            try {
                const res = await fetch(
                    `https://api.just4anime.online/api/v1/meta/sources/${anilistId}?provider=jin&num=${episodeNum}&type=dub`,
                    { headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json' } }
                );
                if (res.ok) {
                    const data = await res.json();
                    if (data.data?.sources?.length > 0) {
                        
                        let subUrl = null;
                        if (data.data.subtitles?.length > 0) {
                            const engSub = data.data.subtitles.find((sub: any) => sub.lang === 'English' || sub.language === 'English');
                            subUrl = engSub ? engSub.url : data.data.subtitles[0].url;
                        }

                        responseData.dub = {
                            available: true,
                            m3u8Url: data.data.sources[0].url,
                            subtitleUrl: subUrl,
                            headers: { 'Origin': 'https://megaplay.buzz', 'Referer': 'https://megaplay.buzz/' }
                        };
                    } else { responseData.dub.error = "No sources array found"; }
                } else { responseData.dub.error = `HTTP ${res.status}`; }
            } catch (e: any) { responseData.dub.error = e.message; }
        })(),

        // ------------------------------------
        // 4. HARD SUB 2 (Just4Anime Sen)
        // ------------------------------------
        (async () => {
            try {
                const res = await fetch(
                    `https://api.just4anime.online/api/v1/meta/sources/${anilistId}?provider=sen&num=${episodeNum}&type=sub`,
                    { headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json' } }
                );
                if (res.ok) {
                    const data = await res.json();
                    if (data.data?.sources?.length > 0) {
                        responseData.hardsub2 = {
                            available: true,
                            m3u8Url: data.data.sources[0].url,
                            headers: { 'Origin': 'https://megaplay.buzz', 'Referer': 'https://megaplay.buzz/' }
                        };
                    } else { responseData.hardsub2.error = "No sources array found"; }
                } else { responseData.hardsub2.error = `HTTP ${res.status}`; }
            } catch (e: any) { responseData.hardsub2.error = e.message; }
        })(),
    ]);

    return c.json({ data: responseData }, 200);
});

anilistRouter.get("/test-anilight", async (c) => {
  const res = await fetch(
    "https://api.anilight.live/api/anime/check-exists?anilistId=21"
  );

  const body = await res.text();

  return c.json({
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    body
  });
});

export { anilistRouter };
