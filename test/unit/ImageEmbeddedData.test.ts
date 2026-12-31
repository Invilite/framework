import {crc32, deflateSync} from "node:zlib";
import {EmbeddedImageContent, EmbeddedText, ImageEmbeddedData} from "../../src/utils/ImageEmbeddedData";

const PNG_SIGNATURE: Buffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, data: Buffer): Buffer {
    const length: Buffer = Buffer.alloc(4);
    length.writeUInt32BE(data.length);

    const body: Buffer = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const checksum: Buffer = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(body));

    return Buffer.concat([length, body, checksum]);
}

function compressedText(keyword: string, text: string): Buffer {
    return pngChunk('zTXt', Buffer.concat([Buffer.from(`${keyword}\0\0`, 'latin1'), deflateSync(Buffer.from(text))]));
}

function cborText(text: string): Buffer {
    const bytes: Buffer = Buffer.from(text, 'utf8');
    const header: Buffer = bytes.length < 24 ? Buffer.from([0x60 + bytes.length]) : Buffer.from([0x78, bytes.length]);

    return Buffer.concat([header, bytes]);
}

function summarize(...items: string[]): EmbeddedImageContent {
    return ImageEmbeddedData.read(Buffer.concat([PNG_SIGNATURE, pngChunk('caBX', Buffer.concat(items.map(cborText)))]));
}

const SOURCE_TYPE: string = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia';

describe('ImageEmbeddedData.read', () => {
    it('nagłówek następnego elementu CBOR nie dokleja się do adresu typu źródła', (): void => {
        expect(summarize(SOURCE_TYPE, 'softwareAgent').contentCredentials?.digitalSourceTypes).toEqual([SOURCE_TYPE]);
    });

    it('powtórzony typ źródła jest zwracany raz', (): void => {
        expect(summarize(SOURCE_TYPE, SOURCE_TYPE).contentCredentials?.digitalSourceTypes).toEqual([SOURCE_TYPE]);
    });

    it('podsumowanie bez magazynu JUMBF ma puste manifests', (): void => {
        expect(summarize(SOURCE_TYPE).contentCredentials).toEqual({
            digitalSourceTypes: [SOURCE_TYPE],
            claimGenerator: null,
            manifests: [],
        });
    });

    it('claim_generator_info przed claim_generator nie jest brany za claim_generator', (): void => {
        const content: EmbeddedImageContent = summarize(
            'claim_generator_info', 'name', 'From Info', 'claim_generator', 'Direct Value',
        );

        expect(content.contentCredentials?.claimGenerator).toBe('Direct Value');
    });

    it('manifest tylko z claim_generator_info daje nazwę generatora', (): void => {
        expect(summarize('claim_generator_info', 'name', 'Example Generator 1.0').contentCredentials?.claimGenerator)
            .toBe('Example Generator 1.0');
    });

    it('deklarowana długość tekstu CBOR poza buforem daje null zamiast wyjątku', (): void => {
        const manifest: Buffer = Buffer.concat([cborText('claim_generator'), Buffer.from([0x7a, 0xff, 0xff, 0xff, 0xff])]);
        const content: EmbeddedImageContent = ImageEmbeddedData.read(
            Buffer.concat([PNG_SIGNATURE, pngChunk('caBX', manifest)]),
        );

        expect(content.contentCredentials?.claimGenerator).toBeNull();
    });

    it('nie czyta bloków za IEND', (): void => {
        const content: EmbeddedImageContent = ImageEmbeddedData.read(Buffer.concat([
            PNG_SIGNATURE, pngChunk('IEND', Buffer.alloc(0)), compressedText('late', 'x'), pngChunk('caBX', Buffer.from('x')),
        ]));

        expect(content.texts).toEqual([]);
        expect(content.contentCredentials).toBeNull();
    });

    it('nie czyta segmentów za SOS w JPEG', (): void => {
        const content: EmbeddedImageContent = ImageEmbeddedData.read(Buffer.concat([
            Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]),
            Buffer.from([0xff, 0xfe, 0x00, 0x04, 0x68, 0x69]),
            Buffer.from([0xff, 0xeb, 0x00, 0x12]), Buffer.from('JP'), Buffer.alloc(14),
        ]));

        expect(content.texts).toEqual([]);
        expect(content.contentCredentials).toBeNull();
    });

    it('liczba rozpakowywanych bloków jest ograniczona, więc wiele bomb nie zajmie pamięci', (): void => {
        const chunks: Buffer[] = Array.from(
            {length: 40}, (_value: unknown, index: number): Buffer => compressedText(`key${index}`, 'value'),
        );

        const keys: string[] = ImageEmbeddedData.read(Buffer.concat([PNG_SIGNATURE, ...chunks])).texts
            .map((text: EmbeddedText): string => text.key);

        expect(keys).toContain('key0');
        expect(keys).not.toContain('key39');
    });

    it.each([
        ['ucięty PNG', Buffer.concat([PNG_SIGNATURE, compressedText('key', 'value').subarray(0, 12)])],
        ['absurdalna długość bloku PNG', Buffer.concat([PNG_SIGNATURE, Buffer.from('ffffffff7a545874', 'hex')])],
        ['iTXt bez separatorów', Buffer.concat([PNG_SIGNATURE, pngChunk('iTXt', Buffer.from('key\0\0\0lang'))])],
        ['ucięty JPEG', Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0xff])],
        ['długość segmentu JPEG poza plikiem', Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0xff, 0xff, 0x41])],
        ['długość segmentu JPEG równa zero', Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0x00, 0x00, 0x41])],
        ['absurdalna długość bloku WebP', Buffer.from('RIFF\x04\0\0\0WEBPEXIF\xff\xff\xff\xff', 'latin1')],
    ])('nie rzuca i nic nie znajduje: %s', (_name: string, buffer: Buffer): void => {
        const content: EmbeddedImageContent = ImageEmbeddedData.read(buffer);

        expect(content.texts).toEqual([]);
        expect(content.contentCredentials).toBeNull();
    });
});
