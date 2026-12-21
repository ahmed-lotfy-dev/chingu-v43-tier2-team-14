import { Router } from "express";
import { GOOGLE_BOOKAPI_URL, GOOGLE_BOOKAPI, NYTIMES_BOOK_KEY, NYTIMES_BOOK_URL, } from "../utils/secrets.js";
import axios from "axios";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { sql } from "drizzle-orm";
import { db } from "../db/index.js";
const booksRouter = Router();
const CACHE_TTL_MS = 60 * 60 * 1000; // fresh for 1 hour
const CACHE_MAX_ENTRIES = 120;
const cache = new Map();
// Cached upstream GET: fresh for CACHE_TTL_MS, then refetches; on upstream
// failure serves the last good (stale) copy instead of throwing — Google/NYT
// rate-limiting (429/503) no longer breaks the UI.
const upstreamGet = async (url) => {
    const hit = cache.get(url);
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
        return hit.data;
    }
    try {
        const response = await axios.get(url, { timeout: 10_000 });
        if (cache.size >= CACHE_MAX_ENTRIES) {
            const oldest = cache.keys().next().value;
            if (oldest)
                cache.delete(oldest);
        }
        cache.set(url, { data: response.data, ts: Date.now() });
        return response.data;
    }
    catch (error) {
        if (hit) {
            console.warn("[books] upstream failed - serving stale cache:", url);
            return hit.data;
        }
        throw error;
    }
};
// GET / last resort: shape local `book` rows like Google volumes so the
// homepage still renders with covers when Google is unreachable.
const coverUrl = (googleBookId) => googleBookId
    ? `https://books.google.com/books/content?id=${googleBookId}&printsec=frontcover&img=1&zoom=1&source=gbs_api`
    : undefined;
const toVolume = (row) => ({
    id: row.google_book_id ?? row.id,
    volumeInfo: {
        title: row.title,
        description: row.description ?? "",
        pageCount: row.page_count ? Number(row.page_count) : null,
        imageLinks: row.google_book_id
            ? { thumbnail: coverUrl(row.google_book_id) }
            : undefined,
    },
});
const dbFallback = async () => {
    try {
        const result = await db.execute(sql `select google_book_id, title, description, page_count
          from book
          order by created_at desc
          limit 40`);
        const rows = result.rows ?? result;
        return { items: rows.map(toVolume), nextCursor: null };
    }
    catch (dbError) {
        console.error("[books] DB fallback failed:", dbError);
        return { items: [], nextCursor: null };
    }
};
// On-disk mirror of successful OpenLibrary responses (survives restarts;
// openlibrary.org resets connections in bursts — stale beats empty).
const OL_CACHE_DIR = "/backend/.cache";
const olFileName = (url) => url.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 100) + ".json";
const olDiskRead = (url) => {
    try {
        const raw = JSON.parse(readFileSync(`${OL_CACHE_DIR}/${olFileName(url)}`, "utf8"));
        return raw && raw.ts && raw.data ? raw : null;
    }
    catch {
        return null;
    }
};
const olDiskWrite = (url, entry) => {
    try {
        mkdirSync(OL_CACHE_DIR, { recursive: true });
        writeFileSync(`${OL_CACHE_DIR}/${olFileName(url)}`, JSON.stringify(entry));
    }
    catch {
        /* best-effort persistence */
    }
};
const shapeOl = (data) => {
    const docs = (data && data.docs) || [];
    if (!docs.length)
        return null;
    return {
        items: docs.map((d) => ({
            id: d.key,
            volumeInfo: {
                title: d.title,
                authors: d.author_name,
                publisher: d.publisher ? d.publisher[0] : undefined,
                publishedDate: d.first_publish_year
                    ? String(d.first_publish_year)
                    : undefined,
                pageCount: d.number_of_pages_median || null,
                imageLinks: d.cover_i
                    ? {
                        thumbnail: `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg`,
                        smallThumbnail: `https://covers.openlibrary.org/b/id/${d.cover_i}-S.jpg`,
                    }
                    : undefined,
            },
        })),
        nextCursor: null,
        source: "openlibrary",
    };
};
// OpenLibrary fallback lane v2 (2026-10-25): 2 attempts (9s then 15s) + the shared
// in-memory cache + an on-disk mirror. A stale copy is always better than an
// empty homepage.
const openLibFallback = async (query, limit = 24) => {
    const q = Array.isArray(query) ? query.join(" ") : query || "subject:fiction";
    const url = `https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&limit=${Math.min(Number(limit) || 24, 40)}`;
    const hit = cache.get(url);
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS)
        return hit.data;
    const disk = olDiskRead(url);
    if (disk && Date.now() - disk.ts < CACHE_TTL_MS) {
        cache.set(url, disk);
        return disk.data;
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            if (attempt)
                await new Promise((r) => setTimeout(r, 1200));
            const response = await axios.get(url, { timeout: attempt ? 15_000 : 9_000 });
            const payload = shapeOl(response.data);
            if (!payload) {
                // degraded 200-with-empty-docs happens in bursts too — retry once
                if (attempt < 1) {
                    lastErr = new Error("no docs");
                    continue;
                }
                break;
            }
            const entry = { data: payload, ts: Date.now() };
            if (cache.size >= CACHE_MAX_ENTRIES) {
                const oldest = cache.keys().next().value;
                if (oldest)
                    cache.delete(oldest);
            }
            cache.set(url, entry);
            olDiskWrite(url, entry);
            return payload;
        }
        catch (error) {
            lastErr = error;
        }
    }
    if (disk) {
        console.warn("[books] openlibrary unhealthy - serving on-disk stale:", lastErr?.message || "n/a");
        cache.set(url, disk);
        return disk.data;
    }
    console.error("[books] openlibrary fallback failed:", lastErr?.message || "no docs");
    return null;
};
// Search books from Google Books API
booksRouter.get("/", async (req, res) => {
    try {
        const url = GOOGLE_BOOKAPI_URL;
        const apiKey = GOOGLE_BOOKAPI;
        if (!apiKey) {
            return res.status(500).json({ message: "Missing Google Books API key." });
        }
        const { category, lang, orderBy, limit = 10, page = 1 } = req.query;
        const searchQuery = category ? String(category) : "books";
        const params = new URLSearchParams({
            q: searchQuery,
            key: apiKey,
        });
        if (lang)
            params.append("langRestrict", String(lang));
        if (orderBy)
            params.append("orderBy", String(orderBy));
        params.append("maxResults", String(limit));
        params.append("startIndex", String((Number(page) - 1) * Number(limit)));
        const fetchUrl = `${url}?${params.toString()}`;
        const data = await upstreamGet(fetchUrl);
        const itemsPerPage = Number(limit);
        const nextPage = Number(page) + 1;
        const hasNextPage = data.items && data.items.length === itemsPerPage;
        return res.status(200).json({
            items: data.items || [],
            nextCursor: hasNextPage ? nextPage : null,
        });
    }
    catch (error) {
        // Upstream failed AND nothing cached: degrade to local DB rows (200)
        // instead of 500ing the homepage (the old broken-covers behavior).
        console.error("[books] home listing failed:", error);
        const openLib = await openLibFallback(typeof req.query.category === "string" && req.query.category
            ? req.query.category
            : "subject:fiction", Number(req.query.limit) || 24);
        return res.status(200).json(openLib ?? (await dbFallback()));
    }
});
// Get book by ISBN from Google Books API
booksRouter.get("/by-isbn/:isbn", async (req, res) => {
    try {
        const { isbn } = req.params;
        const fetchUrl = `${GOOGLE_BOOKAPI_URL}?q=isbn:${isbn}&key=${GOOGLE_BOOKAPI}`;
        const bookData = await upstreamGet(fetchUrl);
        return res.status(200).json({
            book: bookData,
        });
    }
    catch (error) {
        console.error("Fetch error:", error);
        const olByIsbn = await openLibFallback(`isbn:${Array.isArray(req.params.isbn) ? req.params.isbn.join(",") : req.params.isbn}`, 1);
        if (olByIsbn && olByIsbn.items.length) {
            return res.status(200).json({
                book: { totalItems: olByIsbn.items.length, items: olByIsbn.items },
            });
        }
        return res.status(400).json({ message: "Error Fetching Book" });
    }
});
// Get featured books from NYTimes API
booksRouter.get("/featured", async (req, res) => {
    try {
        const fetchUrl = `${NYTIMES_BOOK_URL}/lists/overview.json?api-key=${NYTIMES_BOOK_KEY}`;
        // upstreamGet returns the parsed body — reading .data here was the old
        // AxiosResponse shape and TypeError'd every /featured hit (500s).
        const body = await upstreamGet(fetchUrl);
        const fetchedData = body && body.results ? body.results : null;
        if (!fetchedData) {
            return res.status(200).json({ featuredBooks: { lists: [] } });
        }
        return res.status(200).json({
            featuredBooks: fetchedData,
        });
    }
    catch (error) {
        // NYT quota/invalid-key/timeout — degrade to an empty overview instead
        // of 500-ing and retry-spamming from the client.
        console.error("[books] featured upstream failed:", error?.message);
        return res.status(200).json({ featuredBooks: { lists: [] } });
    }
});
// Search books by query
booksRouter.get("/search/:query", async (req, res) => {
    try {
        const { query } = req.params;
        const url = GOOGLE_BOOKAPI_URL;
        const apiKey = GOOGLE_BOOKAPI;
        if (!apiKey) {
            return res
                .status(500)
                .json({ message: "Missing Google Books API key." });
        }
        // String(): express 5 types req.params values as string | string[] and
        // URLSearchParams wants string (repo commit 708a7e4).
        const params = new URLSearchParams({
            q: String(query),
            key: apiKey,
            maxResults: "40", // Increased results for better search experience
        });
        const fetchUrl = `${url}?${params.toString()}`;
        const data = await upstreamGet(fetchUrl);
        const books = data.items || [];
        return res.status(200).json({ books });
    }
    catch (error) {
        console.error("Search error:", error);
        const openLibSearch = await openLibFallback(String(req.params.query), 40);
        if (openLibSearch) {
            return res.status(200).json({ books: openLibSearch.items });
        }
        return res.status(500).json({
            message: error instanceof Error ? error.message : "Error searching books",
        });
    }
});
export default booksRouter;
