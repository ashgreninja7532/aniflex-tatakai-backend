import * as cheerio from "cheerio";

const BASE_URL = "https://animepahe.pw";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const DDOS_GUARD_HEADERS = { Cookie: "__ddg1_=;__ddg2_=;" };

// ==========================================
// UTILITIES & UNPACKERS
// ==========================================
const substringBefore = (str: string, pat: string) => str.indexOf(pat) === -1 ? str : str.substring(0, str.indexOf(pat));
const substringAfter = (str: string, pat: string) => str.indexOf(pat) === -1 ? str : str.substring(str.indexOf(pat) + pat.length);
const substringAfterLast = (str: string, pat: string) => str.split(pat).pop() ?? "";

function decrypt(packedStr: string, key: string, offsetStr: string, delimiterIndex: number): string {
    const offset = parseInt(offsetStr, 10);
    const delimiter = key[delimiterIndex];
    const radix = delimiterIndex;
    let html = "", i = 0;
    while (i < packedStr.length) {
        let chunk = "";
        while (i < packedStr.length && packedStr[i] !== delimiter) { chunk += packedStr[i]; i++; }
        let chunkWithDigits = chunk;
        for (let j = 0; j < key.length; j++) chunkWithDigits = chunkWithDigits.replaceAll(key[j]!, j.toString());
        html += String.fromCharCode(parseInt(chunkWithDigits, radix) - offset);
        i++;
    }
    return html;
}

class UnBase {
    private readonly dictionary: Record<string, number> = {};
    private alphabet = "";
    constructor(private radix: number) {
        const alpha62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
        const alpha95 = ' !"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~';
        if (radix > 36) {
            if (radix <= 62) this.alphabet = alpha62.substring(0, radix);
            else if (radix <= 95) this.alphabet = alpha95.substring(0, radix);
            for (let i = 0; i < this.alphabet.length; i++) this.dictionary[this.alphabet.charAt(i)] = i;
        }
    }
    unBase(str: string): number {
        if (!this.alphabet) return parseInt(str, this.radix);
        return str.split('').reverse().reduce((acc, char, i) => acc + Math.pow(this.radix, i) * (this.dictionary[char] || 0), 0);
    }
}

function unpackJsAndCombine(packedJS: string): string {
    const exp = /\}\s*\('(.*)',\s*(.*?),\s*(\d+),\s*'(.*?)'\.split\('\|'\)/s;
    const matches = exp.exec(packedJS);
    if (!matches) throw new Error("Not a valid p.a.c.k.e.r payload");
    let payload = matches[1]!.replace(/\\'/g, "'");
    const radix = parseInt(matches[2]!, 10) || 36;
    const symArray = matches[4]!.split("|");
    const unBase = new UnBase(radix);
    return payload.replace(/\b\w+\b/g, (word) => {
        const index = unBase.unBase(word);
        return (index < symArray.length && symArray[index]) ? symArray[index] : word;
    });
}

// ==========================================
// CORE SCRAPER ENGINE
// ==========================================
export class AnimepaheScraper {
    private headers = { ...DDOS_GUARD_HEADERS };

async search(query: string) {
        try {
            const res = await fetch(`${BASE_URL}/api?m=search&l=8&q=${encodeURIComponent(query)}`, { headers: this.headers });
            const json: any = await res.json();
            const results = json?.data || [];

            // Concurrently fetch the specific HTML pages for all search results to grab their AniList IDs
            const detailedResults = await Promise.all(results.map(async (item: any) => {
                let anilistId = null;
                try {
                    const pageRes = await fetch(`${BASE_URL}/anime/${item.session}`, { headers: this.headers });
                    const html = await pageRes.text();
                    const $ = cheerio.load(html);
                    
                    $(".external-links a").each((_, el) => {
                        const href = $(el).attr("href");
                        if (href && href.includes("anilist.co/anime/")) {
                            anilistId = Number(href.match(/anime\/(\d+)/)?.[1]);
                        }
                    });
                } catch (e) {
                    // Silently fail for an individual item if it blocks, returning null for the ID
                }

                return {
                    id: item.session,
                    title: item.title,
                    type: item.type,
                    episodes: item.episodes,
                    status: item.status,
                    year: item.year,
                    season: item.season,
                    score: item.score,
                    poster: item.poster.startsWith("http") ? item.poster : `https://i.animepahe.si/posters/${item.poster}`,
                    session: item.session,
                    anilistId: anilistId // 🛠️ The AniList ID is now included in every search result!
                };
            }));

            return detailedResults;
        } catch { return []; }
    }
    
    async getLatest() {
        try {
            const res = await fetch(`${BASE_URL}/api?m=airing&page=1`, { headers: this.headers });
            const json: any = await res.json();
            return (json?.data || []).map((item: any) => ({
                id: item.anime_session,
                title: item.anime_title,
                episode: item.episode,
                snapshot: item.snapshot.startsWith("http") ? item.snapshot : `https://i.animepahe.si/screenshots/${item.snapshot}`,
                session: item.session,
                fansub: item.fansub,
                created_at: item.created_at,
            }));
        } catch { return []; }
    }

    async getAnimeInfo(id: string) {
        try {
            const res = await fetch(`${BASE_URL}/anime/${id}`, { headers: this.headers });
            const $ = cheerio.load(await res.text());

            const externalLinks: string[] = [];
            let mal_id, anilist_id;

            $(".external-links a").each((_, el) => {
                const href = $(el).attr("href");
                if (!href) return;
                externalLinks.push(href);
                if (href.includes("myanimelist.net/anime/")) mal_id = Number(href.match(/anime\/(\d+)/)?.[1]);
                if (href.includes("anilist.co/anime/")) anilist_id = Number(href.match(/anime\/(\d+)/)?.[1]);
            });

            let type = "TV", episodes = 0, status = "", aired = "", season = "", duration = "", studios = "";
            $(".anime-info p").each((_, el) => {
                const text = $(el).text().trim();
                if (text.includes("Type:")) type = text.replace("Type:", "").trim();
                if (text.includes("Episodes:")) episodes = Number(text.replace("Episodes:", "").trim());
                if (text.includes("Status:")) status = text.replace("Status:", "").trim();
                if (text.includes("Aired:")) aired = text.replace("Aired:", "").trim();
                if (text.includes("Season:")) season = text.replace("Season:", "").trim();
                if (text.includes("Duration:")) duration = text.replace("Duration:", "").trim();
                if (text.includes("Studios:")) studios = text.replace("Studios:", "").trim();
            });

            return {
                id,
                name: $('span[style="user-select:text"]').text().trim(),
                description: $(".anime-synopsis").text().trim(),
                poster: $('img[data-src$=".jpg"]').attr("data-src")?.trim() || null,
                background: $("div.anime-cover").attr("data-src")?.trim() || null,
                genres: $(".anime-genre li").map((_, el) => $(el).text().trim()).get(),
                type, episodes, status, aired, season, duration, studios: studios.split(", "),
                externalLinks, mal_id, anilistId: anilist_id 
            };
        } catch { return null; }
    }


   async getEpisodes(id: string) {
        try {
            const firstPageRes = await fetch(`${BASE_URL}/api?m=release&id=${id}&sort=episode_dsc&page=1`, { headers: this.headers });
            const firstPage: any = await firstPageRes.json();
            if (!firstPage?.data) return [];

            let allData = [...firstPage.data];

            if (firstPage.last_page > 1) {
                const pages = Array.from({ length: firstPage.last_page - 1 }, (_, i) => i + 2);
                const remaining = await Promise.all(pages.map(p => fetch(`${BASE_URL}/api?m=release&id=${id}&sort=episode_dsc&page=${p}`, { headers: this.headers }).then(r => r.json())));
                for (const pageData of remaining as any[]) {
                    if (pageData?.data) allData = allData.concat(pageData.data);
                }
            }

            return allData.map((ep: any) => {
                // 🛠️ Ensure title is properly grabbed, or fallback to "Episode X"
                const episodeTitle = (ep.title && ep.title.trim() !== "") ? ep.title.trim() : `Episode ${ep.episode}`;
                
                return {
                    episodeId: ep.session, // Mapped for Flutter
                    number: ep.episode,    // Mapped for Flutter
                    title: episodeTitle,   // Explicit episode title
                    isFiller: ep.filler === 1,
                    snapshot: ep.snapshot.startsWith("http") ? ep.snapshot : `https://i.animepahe.si/screenshots/${ep.snapshot}`,
                    duration: ep.duration,
                    released: new Date(ep.created_at).toISOString(),
                };
            }).sort((a, b) => a.number - b.number);
        } catch { return []; }
    }
    
    // 🚀 CLIENT-SIDE DELEGATION (Provides the URL for your Flutter WebView)
  async getSources(animeId: string, episodeSession: string) {
        const sources = [];
        try {
            const res = await fetch(`${BASE_URL}/play/${animeId}/${episodeSession}`, { headers: this.headers });
            const html = await res.text();
            const $ = cheerio.load(html);
            
            const buttons = $("div#resolutionMenu > button").toArray();
            const downloadLinks = $("div#pickDownload > a").toArray(); 

            for (let i = 0; i < buttons.length; i++) {
                const btn = $(buttons[i]);
                const dlLink = $(downloadLinks[i]); 

                const audio = btn.attr("data-audio") ?? "unknown";
                const kwikLink = btn.attr("data-src") ?? "";
                const quality = btn.attr("data-resolution") ?? "unknown";

                // 🛠️ REGEX FIX: Now matches both "1,000MB" and "1.7GB"
                const dlText = dlLink.text();
                const sizeMatch = dlText.match(/\(([^)]+(?:MB|GB))\)/i);
                const sizeStr = sizeMatch ? sizeMatch[1].trim() : "Unknown";

                if (kwikLink) {
                    sources.push({
                        quality,
                        audio,
                        sizeMB: sizeStr, // Pushed as exactly what the site says (e.g. "1.7GB")
                        url: kwikLink,
                        isM3U8: false,
                    });
                }
            }
        } catch (err: any) {
            console.error("Failed to fetch resolutions:", err);
        }
        return { sources };
    }
}
