-- Uploaded media is already compressed (JPEG/WebP/GIF/MP4/WebM), so keep StoredObject.data
-- uncompressed out of line: Postgres can then read a byte range (video seeking, streamed
-- downloads) without decompressing the whole file. Applies to values written from now on.
ALTER TABLE "StoredObject" ALTER COLUMN "data" SET STORAGE EXTERNAL;
