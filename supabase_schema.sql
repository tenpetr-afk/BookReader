-- ==============================================================================
-- LuminaReader - Kompletní Supabase Schema (Multi-user Auth + RLS + Kvóty)
-- ==============================================================================

-- 1. Interní schéma pro pomocné bezpečnostní funkce (není vystaveno přes veřejné API)
CREATE SCHEMA IF NOT EXISTS private;
GRANT USAGE ON SCHEMA private TO authenticated;

-- 2. Tabulka uživatelských kvót (výchozí limit pro nově pozvané = 50 MB = 52428800 B)
-- Pozn.: Pro zvýšení limitu adminovi upravte max_storage_bytes a is_admin přímo v Table Editoru.
CREATE TABLE IF NOT EXISTS public.user_quotas (
    user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    max_storage_bytes BIGINT NOT NULL DEFAULT 52428800,
    is_admin BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.user_quotas ENABLE ROW LEVEL SECURITY;

-- 3. Tabulka pro knihy a synchronizaci čtecí pozice (books)
CREATE TABLE IF NOT EXISTS public.books (
    user_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT 'Bez názvu',
    author TEXT DEFAULT NULL,
    file_name TEXT,
    file_type TEXT NOT NULL DEFAULT 'epub' CHECK (file_type IN ('epub', 'pdf')),
    file_path TEXT,
    file_size BIGINT DEFAULT NULL,
    file_hash TEXT DEFAULT NULL,
    cover_path TEXT DEFAULT NULL,
    cover_hash TEXT DEFAULT NULL,
    total_pages INTEGER DEFAULT NULL,
    total_chapters INTEGER DEFAULT NULL,
    total_words INTEGER DEFAULT NULL,
    current_chapter INTEGER NOT NULL DEFAULT 0,
    current_page INTEGER NOT NULL DEFAULT 1,
    scroll_progress DOUBLE PRECISION NOT NULL DEFAULT 0,
    pdf_ruler_height INTEGER NOT NULL DEFAULT 32,
    reading_anchor JSONB DEFAULT NULL,
    bookmarks JSONB DEFAULT '[]'::jsonb,
    progress_updated_at TIMESTAMPTZ DEFAULT NULL,
    is_deleted BOOLEAN DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_books_user_id ON public.books (user_id);
CREATE INDEX IF NOT EXISTS idx_books_updated_at ON public.books (updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_books_progress_updated_at ON public.books (progress_updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_books_is_deleted ON public.books (is_deleted);

ALTER TABLE public.books ENABLE ROW LEVEL SECURITY;

-- 4. Tabulka pro detailní čtecí relace (reading_sessions)
CREATE TABLE IF NOT EXISTS public.reading_sessions (
    user_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    book_id TEXT NOT NULL,
    start_time TIMESTAMPTZ NOT NULL,
    duration INTEGER NOT NULL DEFAULT 0,
    words_read INTEGER NOT NULL DEFAULT 0,
    avg_wpm INTEGER NOT NULL DEFAULT 220,
    peak_wpm INTEGER NOT NULL DEFAULT 220,
    intra_session_samples JSONB DEFAULT '[]'::jsonb,
    is_deleted BOOLEAN DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_reading_sessions_user_id ON public.reading_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_reading_sessions_book_id ON public.reading_sessions (book_id);
CREATE INDEX IF NOT EXISTS idx_reading_sessions_start_time ON public.reading_sessions (start_time DESC);
CREATE INDEX IF NOT EXISTS idx_reading_sessions_updated_at ON public.reading_sessions (updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_reading_sessions_is_deleted_book_id ON public.reading_sessions (is_deleted, book_id);

ALTER TABLE public.reading_sessions ENABLE ROW LEVEL SECURITY;

-- 5. Tabulka pro agregovaný souhrn čtecích statistik (reading_stats_summary)
CREATE TABLE IF NOT EXISTS public.reading_stats_summary (
    user_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
    id TEXT NOT NULL DEFAULT 'global',
    total_words_read INTEGER NOT NULL DEFAULT 0,
    total_reading_seconds INTEGER NOT NULL DEFAULT 0,
    global_avg_wpm INTEGER NOT NULL DEFAULT 220,
    streak_days INTEGER NOT NULL DEFAULT 0,
    last_read_date DATE DEFAULT CURRENT_DATE,
    daily_minutes_map JSONB DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    PRIMARY KEY (user_id, id)
);

ALTER TABLE public.reading_stats_summary ENABLE ROW LEVEL SECURITY;

-- 6. Trigger: automatické přiřazení 50 MB kvóty každému nově pozvanému uživateli
CREATE OR REPLACE FUNCTION private.handle_new_user_quota()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    INSERT INTO public.user_quotas (user_id, max_storage_bytes, is_admin)
    VALUES (NEW.id, 52428800, FALSE)
    ON CONFLICT (user_id) DO NOTHING;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created_quota ON auth.users;
CREATE TRIGGER on_auth_user_created_quota
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION private.handle_new_user_quota();

-- 7. Serverové funkce pro výpočet a vynucení kvóty ve složce uživatele
CREATE OR REPLACE FUNCTION private.get_user_storage_bytes(p_uid UUID)
RETURNS BIGINT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, storage
AS $$
    SELECT COALESCE(SUM(
        CASE
            WHEN (metadata->>'size') ~ '^\d+$' THEN (metadata->>'size')::bigint
            ELSE 0
        END
    ), 0)::bigint
    FROM storage.objects
    WHERE bucket_id = 'book-files'
      AND (storage.foldername(name))[1] = p_uid::text;
$$;

CREATE OR REPLACE FUNCTION private.can_upload_to_book_files(p_uid UUID, p_new_size BIGINT, p_object_name TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, storage, private
AS $$
DECLARE
    v_limit BIGINT;
    v_used BIGINT;
    v_existing_size BIGINT;
BEGIN
    SELECT max_storage_bytes INTO v_limit
    FROM public.user_quotas
    WHERE user_id = p_uid;

    v_limit := COALESCE(v_limit, 52428800);
    v_used := private.get_user_storage_bytes(p_uid);

    SELECT CASE
        WHEN (metadata->>'size') ~ '^\d+$' THEN (metadata->>'size')::bigint
        ELSE 0
    END INTO v_existing_size
    FROM storage.objects
    WHERE bucket_id = 'book-files' AND name = p_object_name;

    v_existing_size := COALESCE(v_existing_size, 0);

    IF COALESCE(p_new_size, 0) > 0 THEN
        RETURN (v_used - v_existing_size + p_new_size) <= v_limit;
    ELSE
        RETURN (v_used - v_existing_size) < v_limit;
    END IF;
END;
$$;

GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO authenticated;

-- Veřejná RPC funkce pro čtečku (vrátí přihlášenému uživateli jen jeho spotřebu a limit)
CREATE OR REPLACE FUNCTION public.get_my_quota_status()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, storage, private
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_limit BIGINT;
    v_is_admin BOOLEAN;
    v_used BIGINT;
BEGIN
    IF v_uid IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT max_storage_bytes, is_admin INTO v_limit, v_is_admin
    FROM public.user_quotas
    WHERE user_id = v_uid;

    v_limit := COALESCE(v_limit, 52428800);
    v_is_admin := COALESCE(v_is_admin, FALSE);
    v_used := private.get_user_storage_bytes(v_uid);

    RETURN jsonb_build_object(
        'used_bytes', v_used,
        'max_bytes', v_limit,
        'is_admin', v_is_admin
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_my_quota_status() FROM anon;
GRANT EXECUTE ON FUNCTION public.get_my_quota_status() TO authenticated;

-- 8. Striktní RLS politiky pro databázi (pouze přihlášený vlastník)
CREATE POLICY "Users read own quota"
ON public.user_quotas FOR SELECT
TO authenticated
USING (auth.uid() = user_id);

CREATE POLICY "Users manage own books"
ON public.books FOR ALL
TO authenticated
USING (auth.uid() = user_id)
WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users manage own reading sessions"
ON public.reading_sessions FOR ALL
TO authenticated
USING (auth.uid() = user_id)
WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users manage own reading stats summary"
ON public.reading_stats_summary FOR ALL
TO authenticated
USING (auth.uid() = user_id)
WITH CHECK (auth.uid() = user_id);

-- 9. Striktní RLS politiky pro Storage 'book-files' (pouze složka vlastního user_id + kontrola kvóty)
CREATE POLICY "Users read own files"
ON storage.objects FOR SELECT
TO authenticated
USING (
    bucket_id = 'book-files'
    AND (storage.foldername(name))[1] = auth.uid()::text
);

CREATE POLICY "Users upload own files within quota"
ON storage.objects FOR INSERT
TO authenticated
WITH CHECK (
    bucket_id = 'book-files'
    AND (storage.foldername(name))[1] = auth.uid()::text
    AND private.can_upload_to_book_files(
        auth.uid(),
        CASE WHEN (metadata->>'size') ~ '^\d+$' THEN (metadata->>'size')::bigint ELSE 0 END,
        name
    )
);

CREATE POLICY "Users update own files within quota"
ON storage.objects FOR UPDATE
TO authenticated
USING (
    bucket_id = 'book-files'
    AND (storage.foldername(name))[1] = auth.uid()::text
)
WITH CHECK (
    bucket_id = 'book-files'
    AND (storage.foldername(name))[1] = auth.uid()::text
    AND private.can_upload_to_book_files(
        auth.uid(),
        CASE WHEN (metadata->>'size') ~ '^\d+$' THEN (metadata->>'size')::bigint ELSE 0 END,
        name
    )
);

CREATE POLICY "Users delete own files"
ON storage.objects FOR DELETE
TO authenticated
USING (
    bucket_id = 'book-files'
    AND (storage.foldername(name))[1] = auth.uid()::text
);