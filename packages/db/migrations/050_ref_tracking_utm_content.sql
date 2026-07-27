-- ref_tracking にクリエイティブ単位の計測列を追加。
-- 複数LP運用でクリエイティブ識別に utm_content / キーワード計測に utm_term を使うため
ALTER TABLE ref_tracking ADD COLUMN utm_content TEXT;
ALTER TABLE ref_tracking ADD COLUMN utm_term TEXT;
