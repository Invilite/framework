import sharp, {Metadata} from "sharp";
import exifr from "exifr";
import {NulChar} from "./NulChar";
import {ContentCredentials, EmbeddedImageContent, EmbeddedText, ImageEmbeddedData} from "./ImageEmbeddedData";

/**
 * EXIF and image metadata read from an untrusted file. Both readers sanitize their output with
 * NulChar so the result can be stored in PostgreSQL `jsonb` (cameras pad EXIF strings with NUL
 * bytes and broken files can carry lone UTF-16 surrogates).
 */
export class ImageMetadata {

    /**
     * Full EXIF, including GPS and maker notes, plus PNG and JPEG text blocks and a content credentials
     * summary. Returns null when nothing is found.
     */
    public static async readExif(buffer: Buffer): Promise<Record<string, unknown> | null> {
        const embedded: EmbeddedImageContent = ImageEmbeddedData.read(buffer);
        const parsed: Record<string, unknown> | undefined = embedded.exifSource === null
            ? undefined
            : await exifr.parse(embedded.exifSource, {
                tiff: true,
                exif: true,
                gps: true,
                jfif: true,
                ifd1: true,
                interop: true,
                makerNote: true,
                userComment: true,
                xmp: true,
                translateKeys: true,
                translateValues: true,
                reviveValues: true,
                sanitize: true,
                mergeOutput: true,
            });

        return ImageMetadata.merge(parsed, embedded.texts, embedded.contentCredentials);
    }

    /**
     * Image metadata as reported by sharp, without the raw EXIF/ICC/IPTC/XMP payloads.
     * Sanitized with NulChar for the same jsonb reasons as readExif.
     */
    public static async readMetadata(buffer: Buffer): Promise<Record<string, unknown>> {
        const metadata: Metadata = await sharp(buffer).metadata();

        delete metadata.exif;
        delete metadata.icc;
        delete metadata.iptc;
        delete metadata.xmpAsString;
        delete metadata.xmp;

        return NulChar.strip(metadata) as unknown as Record<string, unknown>;
    }

    private static merge(
        parsed: Record<string, unknown> | undefined,
        texts: EmbeddedText[],
        contentCredentials: ContentCredentials | null,
    ): Record<string, unknown> | null {
        const userComment: unknown = parsed?.userComment;

        if (!(userComment instanceof Uint8Array) && texts.length === 0 && contentCredentials === null) {
            return NulChar.strip(parsed) ?? null;
        }

        const result: Record<string, unknown> = {...parsed};

        if (userComment instanceof Uint8Array) {
            const decoded: string = ImageEmbeddedData.decodeUserComment(userComment);

            if (decoded === '') {
                delete result.userComment;
            } else {
                result.userComment = decoded;
            }
        }

        for (const text of texts) {
            if (!Object.hasOwn(result, text.key)) {
                result[text.key] = text.value;
            }
        }

        if (contentCredentials !== null) {
            result.C2PA = contentCredentials;
        }

        return Object.keys(result).length === 0 ? null : NulChar.strip(result);
    }
}
