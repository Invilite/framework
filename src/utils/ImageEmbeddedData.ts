import {inflateSync} from "node:zlib";
import {ContentCredentialManifest, ContentCredentialsReader} from "./ContentCredentialsReader";

export interface EmbeddedText {
    key: string;
    value: string;
}

export interface ContentCredentials {
    digitalSourceTypes: string[];
    claimGenerator: string | null;
    manifests: ContentCredentialManifest[];
}

export interface EmbeddedImageContent {
    exifSource: Buffer | null;
    texts: EmbeddedText[];
    contentCredentials: ContentCredentials | null;
}

export class ImageEmbeddedData {

    private static readonly PNG_SIGNATURE: Buffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    private static readonly PNG_XMP_KEYWORD: string = 'XML:com.adobe.xmp';
    private static readonly MAXIMUM_TEXT_CHUNK_BYTES: number = 8 * 1024 * 1024;
    private static readonly MAXIMUM_INFLATED_TEXT_BYTES: number = 1024 * 1024;
    private static readonly MAXIMUM_INFLATED_CHUNKS: number = 16;
    private static readonly MAXIMUM_APP1_PAYLOAD_BYTES: number = 65533;
    private static readonly EXIF_HEADER: Buffer = Buffer.from('Exif\0\0', 'latin1');
    private static readonly XMP_HEADER: Buffer = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
    private static readonly DIGITAL_SOURCE_TYPE_PREFIX: string = 'cv.iptc.org/newscodes/digitalsourcetype/';

    public static read(buffer: Buffer): EmbeddedImageContent {
        if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8) {
            return ImageEmbeddedData.readJpeg(buffer);
        }

        if (buffer.subarray(0, 8).equals(ImageEmbeddedData.PNG_SIGNATURE)) {
            return ImageEmbeddedData.readPng(buffer);
        }

        if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') {
            return ImageEmbeddedData.readWebp(buffer);
        }

        return {exifSource: buffer, texts: [], contentCredentials: null};
    }

    public static decodeUserComment(bytes: Uint8Array): string {
        const characterCode: string = Buffer.from(bytes.subarray(0, 8)).toString('latin1');
        const payload: Buffer = Buffer.from(bytes.subarray(8));

        if (characterCode === 'ASCII\0\0\0') {
            return ImageEmbeddedData.trimEnd(payload.toString('latin1'));
        }

        if (characterCode === 'UNICODE\0') {
            return ImageEmbeddedData.trimEnd(ImageEmbeddedData.decodeUtf16(payload));
        }

        return ImageEmbeddedData.trimEnd(payload.toString('utf8'));
    }

    private static decodeUtf16(payload: Buffer): string {
        const evenPayload: Buffer = payload.subarray(0, payload.length - (payload.length % 2));
        let littleEndian: boolean;

        if (evenPayload[0] === 0xff && evenPayload[1] === 0xfe) {
            littleEndian = true;
        } else if (evenPayload[0] === 0xfe && evenPayload[1] === 0xff) {
            littleEndian = false;
        } else {
            let zeroBalance: number = 0;
            for (let index: number = 0; index < evenPayload.length; index += 2) {
                zeroBalance += Number(evenPayload[index + 1] === 0) - Number(evenPayload[index] === 0);
            }
            littleEndian = zeroBalance > 0;
        }

        return new TextDecoder(littleEndian ? 'utf-16le' : 'utf-16be').decode(evenPayload);
    }

    private static trimEnd(text: string): string {
        let end: number = text.length;
        while (end > 0 && (text[end - 1] === '\0' || text[end - 1].trim() === '')) {
            end--;
        }

        return text.slice(0, end);
    }

    private static readJpeg(buffer: Buffer): EmbeddedImageContent {
        const texts: EmbeddedText[] = [];
        const boxInstances: Map<number, Buffer[]> = new Map<number, Buffer[]>();
        let offset: number = 2;

        while (offset + 2 <= buffer.length && buffer[offset] === 0xff) {
            const marker: number = buffer[offset + 1];

            if (marker === 0xff) {
                offset++;
                continue;
            }

            if (marker === 0xda || marker === 0xd9) {
                break;
            }

            if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
                offset += 2;
                continue;
            }

            if (offset + 4 > buffer.length) {
                break;
            }

            const length: number = buffer.readUInt16BE(offset + 2);
            if (length < 2 || offset + 2 + length > buffer.length) {
                break;
            }

            const payload: Buffer = buffer.subarray(offset + 4, offset + 2 + length);

            if (marker === 0xfe) {
                const comment: string = ImageEmbeddedData.trimEnd(ImageEmbeddedData.decodeComment(payload));
                if (comment !== '') {
                    texts.push({key: 'Comment', value: comment});
                }
            } else if (marker === 0xeb && payload.length >= 16 && payload.toString('latin1', 0, 2) === 'JP') {
                const boxInstance: number = payload.readUInt16BE(2);
                const parts: Buffer[] | undefined = boxInstances.get(boxInstance);

                if (parts) {
                    parts.push(payload.subarray(16));
                } else {
                    boxInstances.set(boxInstance, [payload.subarray(8)]);
                }
            }

            offset += 2 + length;
        }

        return {
            exifSource: buffer,
            texts,
            contentCredentials: ImageEmbeddedData.summarizeCredentials([...boxInstances.values()].flat()),
        };
    }

    private static decodeComment(payload: Buffer): string {
        try {
            return new TextDecoder('utf-8', {fatal: true}).decode(payload);
        } catch {
            return payload.toString('latin1');
        }
    }

    private static readPng(buffer: Buffer): EmbeddedImageContent {
        const texts: EmbeddedText[] = [];
        const credentialParts: Buffer[] = [];
        let remainingInflations: number = ImageEmbeddedData.MAXIMUM_INFLATED_CHUNKS;
        let offset: number = 8;

        const inflate: (compressed: Buffer) => Buffer | null = (compressed: Buffer): Buffer | null => {
            if (remainingInflations === 0) {
                return null;
            }
            remainingInflations--;

            try {
                return inflateSync(compressed, {maxOutputLength: ImageEmbeddedData.MAXIMUM_INFLATED_TEXT_BYTES});
            } catch {
                return null;
            }
        };

        while (offset + 8 <= buffer.length) {
            const length: number = buffer.readUInt32BE(offset);
            const type: string = buffer.toString('latin1', offset + 4, offset + 8);
            const dataStart: number = offset + 8;

            if (type === 'IEND' || dataStart + length > buffer.length) {
                break;
            }

            const data: Buffer = buffer.subarray(dataStart, dataStart + length);

            if (type === 'caBX') {
                credentialParts.push(data);
            } else if ((type === 'zTXt' || type === 'iTXt') && length <= ImageEmbeddedData.MAXIMUM_TEXT_CHUNK_BYTES) {
                const text: EmbeddedText | null = type === 'zTXt'
                    ? ImageEmbeddedData.readCompressedText(data, inflate)
                    : ImageEmbeddedData.readInternationalText(data, inflate);

                if (text) {
                    texts.push(text);
                }
            }

            offset = dataStart + length + 4;
        }

        return {
            exifSource: buffer,
            texts,
            contentCredentials: ImageEmbeddedData.summarizeCredentials(credentialParts),
        };
    }

    private static readCompressedText(data: Buffer, inflate: (compressed: Buffer) => Buffer | null): EmbeddedText | null {
        const keywordEnd: number = data.indexOf(0);
        if (keywordEnd < 1 || data[keywordEnd + 1] !== 0) {
            return null;
        }

        const inflated: Buffer | null = inflate(data.subarray(keywordEnd + 2));

        return inflated === null
            ? null
            : {key: data.toString('latin1', 0, keywordEnd), value: inflated.toString('latin1')};
    }

    private static readInternationalText(data: Buffer, inflate: (compressed: Buffer) => Buffer | null): EmbeddedText | null {
        const keywordEnd: number = data.indexOf(0);
        if (keywordEnd < 1) {
            return null;
        }

        const key: string = data.toString('latin1', 0, keywordEnd);
        const compressed: boolean = data[keywordEnd + 1] === 1;
        const languageEnd: number = data.indexOf(0, keywordEnd + 3);
        const translatedKeywordEnd: number = languageEnd === -1 ? -1 : data.indexOf(0, languageEnd + 1);

        if (key === ImageEmbeddedData.PNG_XMP_KEYWORD || translatedKeywordEnd === -1) {
            return null;
        }

        const stored: Buffer = data.subarray(translatedKeywordEnd + 1);
        const text: Buffer | null = compressed ? inflate(stored) : stored;

        return text === null ? null : {key, value: text.toString('utf8')};
    }

    private static readWebp(buffer: Buffer): EmbeddedImageContent {
        let exif: Buffer | null = null;
        let xmp: Buffer | null = null;
        const credentialParts: Buffer[] = [];
        let offset: number = 12;

        while (offset + 8 <= buffer.length) {
            const type: string = buffer.toString('latin1', offset, offset + 4);
            const length: number = buffer.readUInt32LE(offset + 4);
            const dataStart: number = offset + 8;

            if (dataStart + length > buffer.length) {
                break;
            }

            const data: Buffer = buffer.subarray(dataStart, dataStart + length);

            if (type === 'EXIF') {
                exif = exif ?? data;
            } else if (type === 'XMP ') {
                xmp = xmp ?? data;
            } else if (type === 'C2PA') {
                credentialParts.push(data);
            }

            offset = dataStart + length + (length % 2);
        }

        return {
            exifSource: ImageEmbeddedData.buildJpegCarrier(exif, xmp),
            texts: [],
            contentCredentials: ImageEmbeddedData.summarizeCredentials(credentialParts),
        };
    }

    private static buildJpegCarrier(exif: Buffer | null, xmp: Buffer | null): Buffer | null {
        const segments: Buffer[] = [];
        const append: (header: Buffer, content: Buffer) => void = (header: Buffer, content: Buffer): void => {
            const length: number = header.length + content.length;

            if (length <= ImageEmbeddedData.MAXIMUM_APP1_PAYLOAD_BYTES) {
                const marker: Buffer = Buffer.from([0xff, 0xe1, 0, 0]);
                marker.writeUInt16BE(length + 2, 2);
                segments.push(marker, header, content);
            }
        };

        if (exif) {
            const prefixed: boolean = exif.subarray(0, 6).equals(ImageEmbeddedData.EXIF_HEADER);
            append(ImageEmbeddedData.EXIF_HEADER, prefixed ? exif.subarray(6) : exif);
        }

        if (xmp) {
            append(ImageEmbeddedData.XMP_HEADER, xmp);
        }

        return segments.length === 0
            ? null
            : Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, Buffer.from([0xff, 0xd9])]);
    }

    private static summarizeCredentials(parts: Buffer[]): ContentCredentials | null {
        if (parts.length === 0) {
            return null;
        }

        const manifest: Buffer = Buffer.concat(parts);

        return {
            digitalSourceTypes: ImageEmbeddedData.findDigitalSourceTypes(manifest),
            claimGenerator: ImageEmbeddedData.findClaimGenerator(manifest),
            manifests: ContentCredentialsReader.manifests(manifest),
        };
    }

    private static findDigitalSourceTypes(manifest: Buffer): string[] {
        const pattern: RegExp = /https?:\/\/cv\.iptc\.org\/newscodes\/digitalsourcetype\/[A-Za-z]+/g;
        const found: Set<string> = new Set<string>();

        for (const match of manifest.toString('latin1').matchAll(pattern)) {
            const declaredLength: number | null = ImageEmbeddedData.cborLengthBefore(manifest, match.index);
            const minimumLength: number = match[0].indexOf(ImageEmbeddedData.DIGITAL_SOURCE_TYPE_PREFIX)
                + ImageEmbeddedData.DIGITAL_SOURCE_TYPE_PREFIX.length + 1;
            const cut: boolean = declaredLength !== null && declaredLength >= minimumLength && declaredLength < match[0].length;

            found.add(cut ? match[0].slice(0, declaredLength as number) : match[0]);
        }

        return [...found];
    }

    private static cborLengthBefore(manifest: Buffer, textStart: number): number | null {
        if (textStart >= 2 && manifest[textStart - 2] === 0x78) {
            return manifest[textStart - 1];
        }

        if (textStart >= 3 && manifest[textStart - 3] === 0x79) {
            return manifest.readUInt16BE(textStart - 2);
        }

        return null;
    }

    private static findClaimGenerator(manifest: Buffer): string | null {
        const directKey: Buffer = Buffer.from('\x6fclaim_generator', 'latin1');

        for (let at: number = manifest.indexOf(directKey); at !== -1; at = manifest.indexOf(directKey, at + 1)) {
            const value: string | null = ImageEmbeddedData.readCborText(manifest, at + directKey.length);
            if (value !== null) {
                return value;
            }
        }

        const infoKey: Buffer = Buffer.from('\x74claim_generator_info', 'latin1');
        const nameKey: Buffer = Buffer.from('\x64name', 'latin1');
        const infoAt: number = manifest.indexOf(infoKey);
        const nameAt: number = infoAt === -1 ? -1 : manifest.indexOf(nameKey, infoAt + infoKey.length);

        return nameAt === -1 ? null : ImageEmbeddedData.readCborText(manifest, nameAt + nameKey.length);
    }

    private static readCborText(manifest: Buffer, offset: number): string | null {
        if (offset >= manifest.length || manifest[offset] >> 5 !== 3) {
            return null;
        }

        const additional: number = manifest[offset] & 0x1f;
        let length: number = additional;
        let start: number = offset + 1;

        if (additional >= 24) {
            const lengthBytes: number = additional <= 26 ? 2 ** (additional - 24) : 0;
            if (lengthBytes === 0 || start + lengthBytes > manifest.length) {
                return null;
            }

            length = manifest.readUIntBE(start, lengthBytes);
            start += lengthBytes;
        }

        return start + length > manifest.length ? null : manifest.toString('utf8', start, start + length);
    }
}
