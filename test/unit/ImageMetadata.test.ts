import sharp from "sharp";
import {crc32, deflateSync} from "node:zlib";
import {ImageMetadata} from "../../src/utils/ImageMetadata";

async function jpeg(overrides: {withExif?: boolean} = {}): Promise<Buffer> {
    const base: Buffer = await sharp({
        create: {width: 40, height: 30, channels: 3, background: {r: 10, g: 20, b: 30}},
    }).jpeg().toBuffer();

    if (!overrides.withExif) {
        return base;
    }

    return sharp(base).withExif({
        IFD0: {Make: 'Cam\u0000\u0000', Model: 'CameraModelX'},
        IFD3: {
            GPSLatitudeRef: 'N',
            GPSLatitude: '51/1 30/1 3230/100',
            GPSLongitudeRef: 'E',
            GPSLongitude: '0/1 7/1 4366/100',
        },
    }).jpeg().toBuffer();
}

/** sharp truncates a NUL passed to withExif at encode time; inject one into the written field instead. */
function injectNulIntoModel(buffer: Buffer): Buffer {
    const copy: Buffer = Buffer.from(buffer);
    const index: number = copy.indexOf(Buffer.from('CameraModelX'));
    expect(index).toBeGreaterThan(-1);
    copy[index + 6] = 0;
    return copy;
}

describe('ImageMetadata.readExif', () => {
    it('zwraca EXIF z GPS, a NUL z pola tekstowego jest usunięty', async (): Promise<void> => {
        const buffer: Buffer = injectNulIntoModel(await jpeg({withExif: true}));

        const exif: Record<string, unknown> | null = await ImageMetadata.readExif(buffer);

        expect(exif).not.toBeNull();
        expect(exif!.Make).toBe('Cam');
        expect(exif!.Model).toBe('CameraodelX');
        expect(exif!.GPSLatitudeRef).toBe('N');
        expect(exif!.GPSLatitude).toEqual([51, 30, 32.3]);
        expect(exif!.GPSLongitude).toEqual([0, 7, 43.66]);
        expect(exif!.latitude).toBeCloseTo(51.50897, 4);
        expect(exif!.longitude).toBeCloseTo(0.12879, 4);
    });

    it('wynik jest bezpieczny dla jsonb: bez NUL i bez samotnych surogatów', async (): Promise<void> => {
        const exif: Record<string, unknown> | null = await ImageMetadata.readExif(
            injectNulIntoModel(await jpeg({withExif: true})),
        );

        const serialized: string = JSON.stringify(exif);
        expect(serialized).not.toContain('\\u0000');
        expect(serialized).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    });

    it('plik bez EXIF → null', async (): Promise<void> => {
        await expect(ImageMetadata.readExif(await jpeg())).resolves.toBeNull();
    });
});

const SOURCE_TYPE: string = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia';
const XMP: string = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    + '<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:CreatorTool="Example Tool"/>'
    + '</rdf:RDF></x:xmpmeta>';

function blank(): sharp.Sharp {
    return sharp({create: {width: 40, height: 30, channels: 3, background: {r: 10, g: 20, b: 30}}});
}

function pngChunk(type: string, data: Buffer): Buffer {
    const length: Buffer = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body: Buffer = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const checksum: Buffer = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(body));

    return Buffer.concat([length, body, checksum]);
}

async function png(...chunks: Buffer[]): Promise<Buffer> {
    const base: Buffer = await blank().png().toBuffer();

    return Buffer.concat([base.subarray(0, 33), ...chunks, base.subarray(33)]);
}

function internationalText(keyword: string, text: string, compressed: boolean = false): Buffer {
    const bytes: Buffer = Buffer.from(text, 'utf8');

    return pngChunk('iTXt', Buffer.concat([
        Buffer.from(`${keyword}\0`, 'latin1'),
        Buffer.from([compressed ? 1 : 0, 0, 0, 0]),
        compressed ? deflateSync(bytes) : bytes,
    ]));
}

function compressedText(keyword: string, text: string): Buffer {
    return pngChunk('zTXt', Buffer.concat([
        Buffer.from(`${keyword}\0\0`, 'latin1'), deflateSync(Buffer.from(text, 'latin1')),
    ]));
}

function jpegSegment(marker: number, payload: Buffer): Buffer {
    const header: Buffer = Buffer.from([0xff, marker, 0, 0]);
    header.writeUInt16BE(payload.length + 2, 2);

    return Buffer.concat([header, payload]);
}

async function jpegWith(...segments: Buffer[]): Promise<Buffer> {
    const base: Buffer = await jpeg();

    return Buffer.concat([base.subarray(0, 2), ...segments, base.subarray(2)]);
}

function cborText(text: string): Buffer {
    const bytes: Buffer = Buffer.from(text, 'utf8');
    const header: Buffer = bytes.length < 24 ? Buffer.from([0x60 + bytes.length]) : Buffer.from([0x78, bytes.length]);

    return Buffer.concat([header, bytes]);
}

type TestCborValue = string | number | boolean | null | TestCborValue[] | Map<string, TestCborValue>;

function testCborHead(major: number, length: number): Buffer {
    if (length < 24) {
        return Buffer.from([(major << 5) | length]);
    }
    if (length < 0x100) {
        return Buffer.from([(major << 5) | 24, length]);
    }
    if (length < 0x10000) {
        const bytes: Buffer = Buffer.alloc(3);
        bytes[0] = (major << 5) | 25;
        bytes.writeUInt16BE(length, 1);
        return bytes;
    }
    const bytes: Buffer = Buffer.alloc(5);
    bytes[0] = (major << 5) | 26;
    bytes.writeUInt32BE(length, 1);
    return bytes;
}

function testCbor(value: TestCborValue): Buffer {
    if (typeof value === 'string') {
        const bytes: Buffer = Buffer.from(value, 'utf8');
        return Buffer.concat([testCborHead(3, bytes.length), bytes]);
    }
    if (value === null) {
        return Buffer.from([0xf6]);
    }
    if (typeof value === 'number') {
        return testCborHead(0, value);
    }
    if (typeof value === 'boolean') {
        return Buffer.from([value ? 0xf5 : 0xf4]);
    }
    if (Array.isArray(value)) {
        return Buffer.concat([testCborHead(4, value.length), ...value.map((item: TestCborValue): Buffer => testCbor(item))]);
    }
    if (value instanceof Map) {
        const parts: Buffer[] = [testCborHead(5, value.size)];
        for (const [key, item] of value) {
            parts.push(testCbor(key), testCbor(item));
        }
        return Buffer.concat(parts);
    }
    throw new Error('Unsupported test CBOR value');
}

function testBox(type: string, ...parts: Buffer[]): Buffer {
    const content: Buffer = Buffer.concat(parts);
    const header: Buffer = Buffer.alloc(8);
    header.writeUInt32BE(content.length + 8, 0);
    header.write(type, 4, 'latin1');
    return Buffer.concat([header, content]);
}

function testJumd(label: string): Buffer {
    return testBox('jumd', Buffer.alloc(16), Buffer.from([0x02]), Buffer.from(`${label}\0`, 'utf8'));
}

function testJumbf(label: string, ...children: Buffer[]): Buffer {
    return testBox('jumb', testJumd(label), ...children);
}

function testCborBox(value: TestCborValue): Buffer {
    return testBox('cbor', testCbor(value));
}

async function jpegWithUserComment(code: string, payload: Buffer): Promise<Buffer> {
    const placeholder: string = 'P'.repeat(payload.length);
    const buffer: Buffer = await blank().withExif({IFD2: {UserComment: placeholder}}).jpeg().toBuffer();
    const at: number = buffer.indexOf(`ASCII\0\0\0${placeholder}`, 0, 'latin1');
    expect(at).toBeGreaterThan(-1);
    buffer.write(code, at, 'latin1');
    payload.copy(buffer, at + 8);

    return buffer;
}

describe('ImageMetadata.readExif: dane osadzone', () => {
    it('WebP z EXIF i XMP jest czytany zamiast rzucać wyjątek o nieznanym formacie', async (): Promise<void> => {
        const buffer: Buffer = await blank().withExif({IFD0: {Make: 'Cam'}}).withXmp(XMP).webp().toBuffer();

        const exif: Record<string, unknown> | null = await ImageMetadata.readExif(buffer);

        expect(exif).toMatchObject({Make: 'Cam', CreatorTool: 'Example Tool'});
    });

    it('WebP tylko z XMP nie gubi XMP', async (): Promise<void> => {
        const buffer: Buffer = await blank().withXmp(XMP).webp().toBuffer();

        await expect(ImageMetadata.readExif(buffer)).resolves.toMatchObject({CreatorTool: 'Example Tool'});
    });

    it('WebP z EXIF jako gołym TIFF po bloku o nieparzystej długości jest czytany', async (): Promise<void> => {
        const source: Buffer = await blank().withExif({IFD0: {Make: 'Cam'}}).webp().toBuffer();
        const at: number = source.indexOf('Exif\0\0', 0, 'latin1');
        const tiff: Buffer = source.subarray(at + 6, at + source.readUInt32LE(at - 4));
        const riffChunk: (type: string, data: Buffer) => Buffer = (type: string, data: Buffer): Buffer => {
            const header: Buffer = Buffer.alloc(8);
            header.write(type, 'latin1');
            header.writeUInt32LE(data.length, 4);

            return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
        };
        const buffer: Buffer = Buffer.concat([
            Buffer.from('RIFF\0\0\0\0WEBP', 'latin1'), riffChunk('JUNK', Buffer.from('odd')), riffChunk('EXIF', tiff),
        ]);

        await expect(ImageMetadata.readExif(buffer)).resolves.toMatchObject({Make: 'Cam'});
    });

    it.each([
        ['bez metadanych', 0],
        ['ucięty', 7],
    ])('WebP %s daje null zamiast wyjątku', async (_name: string, cut: number): Promise<void> => {
        const buffer: Buffer = await blank().webp().toBuffer();

        await expect(ImageMetadata.readExif(buffer.subarray(0, buffer.length - cut))).resolves.toBeNull();
    });

    it('chunk C2PA w WebP trafia do podsumowania', async (): Promise<void> => {
        const manifest: Buffer = cborText(SOURCE_TYPE);
        const header: Buffer = Buffer.alloc(8);
        header.write('C2PA', 'latin1');
        header.writeUInt32LE(manifest.length, 4);
        const base: Buffer = await blank().webp().toBuffer();
        const buffer: Buffer = Buffer.concat([base, header, manifest, Buffer.alloc(manifest.length % 2)]);

        await expect(ImageMetadata.readExif(buffer)).resolves.toEqual({
            C2PA: {digitalSourceTypes: [SOURCE_TYPE], claimGenerator: null, manifests: []},
        });
    });

    it('iTXt z polskimi znakami nie ginie ani nie jest psuty przez Latin-1', async (): Promise<void> => {
        const buffer: Buffer = await png(internationalText('parameters', 'zażółć gęślą jaźń'));

        await expect(ImageMetadata.readExif(buffer)).resolves.toMatchObject({parameters: 'zażółć gęślą jaźń'});
    });

    it('skompresowany iTXt i zTXt są rozpakowywane', async (): Promise<void> => {
        const buffer: Buffer = await png(internationalText('first', 'łódź', true), compressedText('second', 'plain'));

        await expect(ImageMetadata.readExif(buffer)).resolves.toMatchObject({first: 'łódź', second: 'plain'});
    });

    it('bomba zTXt ponad limit jest pomijana bez wyjątku, a pozostałe klucze zostają', async (): Promise<void> => {
        const buffer: Buffer = await png(
            compressedText('bomb', 'a'.repeat(2 * 1024 * 1024)), compressedText('other', 'kept'),
        );

        const exif: Record<string, unknown> | null = await ImageMetadata.readExif(buffer);

        expect(exif).not.toHaveProperty('bomb');
        expect(exif).toMatchObject({other: 'kept', ImageWidth: 40});
    });

    it('klucz ustawiony przez tEXt nie jest nadpisywany przez późniejszy iTXt', async (): Promise<void> => {
        const buffer: Buffer = await png(
            pngChunk('tEXt', Buffer.from('parameters\0first', 'latin1')), internationalText('parameters', 'second'),
        );

        await expect(ImageMetadata.readExif(buffer)).resolves.toMatchObject({parameters: 'first'});
    });

    it.each([
        ['UTF-8', Buffer.from('notatka żółta', 'utf8'), 'notatka żółta'],
        ['Latin-1', Buffer.from('caf\u00e9', 'latin1'), 'café'],
    ])('komentarz JPEG COM (%s) jest zwracany', async (_name: string, payload: Buffer, expected: string): Promise<void> => {
        const buffer: Buffer = await jpegWith(jpegSegment(0xfe, payload));

        await expect(ImageMetadata.readExif(buffer)).resolves.toEqual({Comment: expected});
    });

    it.each([
        ['ASCII', 'ASCII\0\0\0', Buffer.from('plain text  \0\0', 'latin1'), 'plain text'],
        ['UNICODE little-endian bez BOM', 'UNICODE\0', Buffer.from('zażółć ok', 'utf16le'), 'zażółć ok'],
        ['UNICODE big-endian bez BOM', 'UNICODE\0', Buffer.from('zażółć ok', 'utf16le').swap16(), 'zażółć ok'],
        ['UNICODE little-endian z BOM', 'UNICODE\0', Buffer.from('\ufeffżółw', 'utf16le'), 'żółw'],
        ['bez kodu znaków', '\0\0\0\0\0\0\0\0', Buffer.from('gęś', 'utf8'), 'gęś'],
    ])('userComment %s wraca jako tekst, nie bajty, a bufor wejściowy się nie zmienia', async (
        _name: string, code: string, payload: Buffer, expected: string,
    ): Promise<void> => {
        const buffer: Buffer = await jpegWithUserComment(code, payload);
        const original: Buffer = Buffer.from(buffer);

        await expect(ImageMetadata.readExif(buffer)).resolves.toMatchObject({userComment: expected});
        expect(buffer.equals(original)).toBe(true);
    });

    it('pusty userComment usuwa klucz', async (): Promise<void> => {
        const buffer: Buffer = await jpegWithUserComment('ASCII\0\0\0', Buffer.alloc(6));

        const exif: Record<string, unknown> | null = await ImageMetadata.readExif(buffer);

        expect(exif).not.toBeNull();
        expect(exif).not.toHaveProperty('userComment');
    });

    it('manifest C2PA pocięty między dwa segmenty APP11 jest sklejany bez powtórzonego nagłówka', async (): Promise<void> => {
        const manifest: Buffer = Buffer.concat(
            [cborText('claim_generator'), cborText('Example Generator 1.0'), cborText(SOURCE_TYPE)],
        );
        const boxHeader: Buffer = Buffer.alloc(8);
        boxHeader.writeUInt32BE(manifest.length + 8);
        boxHeader.write('jumb', 4, 'latin1');
        const split: number = manifest.indexOf('digitalsourcetype') + 5;
        const segment: (sequence: number, part: Buffer) => Buffer = (sequence: number, part: Buffer): Buffer => {
            const prefix: Buffer = Buffer.from([0x4a, 0x50, 0, 1, 0, 0, 0, sequence]);

            return jpegSegment(0xeb, Buffer.concat([prefix, boxHeader, part]));
        };
        const buffer: Buffer = await jpegWith(
            segment(1, manifest.subarray(0, split)), segment(2, manifest.subarray(split)),
        );

        await expect(ImageMetadata.readExif(buffer)).resolves.toEqual({
            C2PA: {digitalSourceTypes: [SOURCE_TYPE], claimGenerator: 'Example Generator 1.0', manifests: []},
        });
    });

    it('manifest pocięty między dwa segmenty APP11 oddaje czynności', async (): Promise<void> => {
        const action: Map<string, TestCborValue> = new Map<string, TestCborValue>([
            ['action', 'c2pa.created'],
            ['softwareAgent', 'Example Generator'],
        ]);
        const assertion: Buffer = testJumbf(
            'c2pa.actions',
            testCborBox(new Map<string, TestCborValue>([['actions', [action]]])),
        );
        const manifest: Buffer = testJumbf(
            'urn:uuid:manifest-split',
            testJumbf('c2pa.assertions', assertion),
            testJumbf('c2pa.claim', testCborBox(new Map<string, TestCborValue>([['claim_generator', 'Example Generator']]))),
        );
        const storeContent: Buffer = Buffer.concat([testJumd('c2pa'), manifest]);
        const boxHeader: Buffer = Buffer.alloc(8);
        boxHeader.writeUInt32BE(storeContent.length + 8, 0);
        boxHeader.write('jumb', 4, 'latin1');
        const split: number = Math.floor(storeContent.length / 2);
        const segment: (sequence: number, part: Buffer) => Buffer = (sequence: number, part: Buffer): Buffer => {
            const prefix: Buffer = Buffer.from([0x4a, 0x50, 0, 1, 0, 0, 0, sequence]);

            return jpegSegment(0xeb, Buffer.concat([prefix, boxHeader, part]));
        };
        const buffer: Buffer = await jpegWith(
            segment(1, storeContent.subarray(0, split)), segment(2, storeContent.subarray(split)),
        );

        await expect(ImageMetadata.readExif(buffer)).resolves.toMatchObject({
            C2PA: {
                manifests: [{
                    label: 'urn:uuid:manifest-split',
                    actions: [{action: 'c2pa.created', softwareAgent: 'Example Generator'}],
                }],
            },
        });
    });

    it('chunk caBX w PNG trafia do podsumowania', async (): Promise<void> => {
        const buffer: Buffer = await png(pngChunk('caBX', cborText(SOURCE_TYPE)));

        await expect(ImageMetadata.readExif(buffer)).resolves.toMatchObject({
            C2PA: {digitalSourceTypes: [SOURCE_TYPE], claimGenerator: null},
        });
    });

    it('adres w danych obrazu PNG nie tworzy klucza C2PA', async (): Promise<void> => {
        const base: Buffer = await png();
        const buffer: Buffer = Buffer.concat([
            base.subarray(0, 33), pngChunk('IDAT', Buffer.from(SOURCE_TYPE)), base.subarray(33),
        ]);

        await expect(ImageMetadata.readExif(buffer)).resolves.not.toHaveProperty('C2PA');
    });
});

describe('ImageMetadata.readMetadata', () => {
    it('zwraca wymiary, ale bez surowych exif/icc/iptc/xmp/xmpAsString', async (): Promise<void> => {
        const metadata: Record<string, unknown> = await ImageMetadata.readMetadata(await jpeg({withExif: true}));

        expect(metadata.width).toBe(40);
        expect(metadata.height).toBe(30);
        expect(metadata.format).toBe('jpeg');
        expect(metadata).not.toHaveProperty('exif');
        expect(metadata).not.toHaveProperty('icc');
        expect(metadata).not.toHaveProperty('iptc');
        expect(metadata).not.toHaveProperty('xmp');
        expect(metadata).not.toHaveProperty('xmpAsString');
        expect(JSON.stringify(metadata)).not.toContain('\\u0000');
    });
});
