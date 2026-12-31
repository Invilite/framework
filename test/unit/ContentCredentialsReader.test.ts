import {
    ContentCredentialAction,
    ContentCredentialIngredient,
    ContentCredentialManifest,
    ContentCredentialsReader,
} from "../../src/utils/ContentCredentialsReader";

type CborValue = string | number | boolean | null | Buffer | CborValue[] | Map<string, CborValue>;

function cborHead(major: number, length: number): Buffer {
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

function cbor(value: CborValue): Buffer {
    if (typeof value === 'string') {
        const bytes: Buffer = Buffer.from(value, 'utf8');
        return Buffer.concat([cborHead(3, bytes.length), bytes]);
    }
    if (Buffer.isBuffer(value)) {
        return Buffer.concat([cborHead(2, value.length), value]);
    }
    if (typeof value === 'boolean') {
        return Buffer.from([value ? 0xf5 : 0xf4]);
    }
    if (value === null) {
        return Buffer.from([0xf6]);
    }
    if (typeof value === 'number') {
        if (Number.isInteger(value) && value >= 0) {
            return cborHead(0, value);
        }
        const bytes: Buffer = Buffer.alloc(9);
        bytes[0] = 0xfb;
        bytes.writeDoubleBE(value, 1);
        return bytes;
    }
    if (Array.isArray(value)) {
        return Buffer.concat([cborHead(4, value.length), ...value.map((item: CborValue): Buffer => cbor(item))]);
    }
    if (value instanceof Map) {
        const parts: Buffer[] = [cborHead(5, value.size)];
        for (const [key, item] of value) {
            parts.push(cbor(key), cbor(item));
        }
        return Buffer.concat(parts);
    }
    throw new Error('Unsupported test CBOR value');
}

function box(type: string, ...parts: Buffer[]): Buffer {
    const content: Buffer = Buffer.concat(parts);
    const header: Buffer = Buffer.alloc(8);
    header.writeUInt32BE(content.length + 8, 0);
    header.write(type, 4, 'latin1');
    return Buffer.concat([header, content]);
}

function jumd(label: string): Buffer {
    return box('jumd', Buffer.alloc(16), Buffer.from([0x02]), Buffer.from(`${label}\0`, 'utf8'));
}

function jumbf(label: string, ...children: Buffer[]): Buffer {
    return box('jumb', jumd(label), ...children);
}

function cborBox(value: CborValue): Buffer {
    return box('cbor', cbor(value));
}

function mapOf(entries: [string, CborValue][]): Map<string, CborValue> {
    return new Map<string, CborValue>(entries);
}

function assertion(label: string, value: CborValue): Buffer {
    return jumbf(label, cborBox(value));
}

function actionsAssertion(label: string, actions: Map<string, CborValue>[]): Buffer {
    return assertion(label, mapOf([['actions', actions]]));
}

function buildManifest(label: string, assertions: Buffer[], claim: CborValue = mapOf([])): Buffer {
    return jumbf(label, jumbf('c2pa.assertions', ...assertions), jumbf('c2pa.claim', cborBox(claim)));
}

function store(...manifests: Buffer[]): Buffer {
    return jumbf('c2pa', ...manifests);
}

function hostileCbor(bytes: Buffer): Buffer {
    return store(buildManifest('manifest-hostile', [jumbf('c2pa.actions', box('cbor', bytes))]));
}

function utf8Size(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function heavyParameters(prefix: string): Map<string, CborValue> {
    const entries: [string, CborValue][] = [];
    for (let index: number = 0; index < 16; index++) {
        entries.push([`${prefix}-${index}`.padEnd(300, 'x'), 'ż'.repeat(300)]);
    }
    return new Map<string, CborValue>(entries);
}

function heavyAction(name: string, prefix: string): Map<string, CborValue> {
    return mapOf([
        ['action', name],
        ['when', 'ż'.repeat(300)],
        ['softwareAgent', 'ż'.repeat(300)],
        ['digitalSourceType', 'ż'.repeat(300)],
        ['parameters', heavyParameters(prefix)],
    ]);
}

function heavyIngredient(index: number): Map<string, CborValue> {
    const marker: string = `ingredient-${index}-`;
    const long: string = `${marker}${'ż'.repeat(300)}`;
    return mapOf([
        ['relationship', long],
        ['dc:title', long],
        ['dc:format', long],
        ['c2pa_manifest', mapOf([['url', `self#jumbf=/c2pa/${long}`]])],
    ]);
}

describe('ContentCredentialsReader.manifests', () => {
    it('manifesty są w kolejności z pliku, więc ostatni jest aktywny', (): void => {
        const first: Buffer = buildManifest(
            'manifest-old',
            [actionsAssertion('c2pa.actions', [mapOf([['action', 'c2pa.opened']])])],
            mapOf([['claim_generator', 'Example Old']]),
        );
        const second: Buffer = buildManifest(
            'manifest-new',
            [actionsAssertion('c2pa.actions', [mapOf([['action', 'c2pa.saved']])])],
            mapOf([['claim_generator_info', mapOf([['name', 'Example New']])]]),
        );

        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(first, second));

        expect(result.map((manifest: ContentCredentialManifest): string => manifest.label))
            .toEqual(['manifest-old', 'manifest-new']);
        expect(result[1].actions[0].action).toBe('c2pa.saved');
        expect(result[0].generator).toBe('Example Old');
        expect(result[1].generator).toBe('Example New');
    });

    it('generator pochodzi z pierwszego elementu tablicy claim_generator_info', (): void => {
        const manifest: Buffer = buildManifest('manifest-generator', [], mapOf([
            ['claim_generator_info', [mapOf([['name', 'Example Array Generator']])]],
        ]));

        expect(ContentCredentialsReader.manifests(store(manifest))[0].generator)
            .toBe('Example Array Generator');
    });

    it('czynność oddaje narzędzie zapisane jako tekst i jako mapę z name', (): void => {
        const actions: Map<string, CborValue>[] = [
            mapOf([['action', 'c2pa.created'], ['softwareAgent', 'Example Text Agent']]),
            mapOf([['action', 'c2pa.edited'], ['softwareAgent', mapOf([['name', 'Example Map Agent']])]]),
        ];

        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(
            store(buildManifest('manifest-agent', [actionsAssertion('c2pa.actions', actions)])),
        );

        expect(result[0].actions.map((action: ContentCredentialAction): string | null => action.softwareAgent))
            .toEqual(['Example Text Agent', 'Example Map Agent']);
    });

    it('składnik wskazuje manifest po etykiecie z activeManifest i ze starszego c2pa_manifest', (): void => {
        const activeIngredient: Map<string, CborValue> = mapOf([
            ['relationship', 'parentOf'],
            ['dc:title', 'Parent'],
            ['dc:format', 'image/jpeg'],
            ['activeManifest', mapOf([
                ['url', 'self#jumbf=/c2pa/parent-label'],
                ['hash', Buffer.alloc(32, 7)],
            ])],
            ['validationResults', mapOf([
                ['activeManifest', mapOf([
                    ['success', [mapOf([
                        ['code', 'assertion.hash.valid'],
                        ['url', 'self#jumbf=/c2pa/other-label/c2pa.signature'],
                        ['explanation', 'ok'],
                    ])]],
                    ['informational', []],
                    ['failure', []],
                ])],
            ])],
        ]);
        const olderIngredient: Map<string, CborValue> = mapOf([
            ['relationship', 'componentOf'],
            ['dc:title', 'Older'],
            ['dc:format', 'image/png'],
            ['c2pa_manifest', mapOf([['url', 'self#jumbf=/c2pa/older-label']])],
        ]);
        const manifest: Buffer = buildManifest('manifest-ingredients', [
            assertion('c2pa.ingredient.v3', activeIngredient),
            assertion('c2pa.ingredient', olderIngredient),
        ]);

        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(manifest));

        expect(result[0].ingredients).toEqual([
            {relationship: 'parentOf', title: 'Parent', format: 'image/jpeg', manifest: 'parent-label'},
            {relationship: 'componentOf', title: 'Older', format: 'image/png', manifest: 'older-label'},
        ]);
    });

    it.each([
        [
            'CBOR uint64 ponad 2^53',
            (): Buffer => {
                const bytes: Buffer = Buffer.alloc(9);
                bytes[0] = 0x1b;
                bytes.writeBigUInt64BE(BigInt(2 ** 53), 1);
                return store(buildManifest('manifest-unknown', [
                    jumbf('c2pa.ingredient', box('cbor', bytes)),
                ]));
            },
        ],
        [
            'zagnieżdżenie głębsze niż 32',
            (): Buffer => {
                const bytes: Buffer = Buffer.concat([Buffer.alloc(100, 0x81), Buffer.from([0xf6])]);
                return store(buildManifest('manifest-unknown', [
                    jumbf('c2pa.ingredient', box('cbor', bytes)),
                ]));
            },
        ],
        [
            'wartość główna to tekst',
            (): Buffer => store(buildManifest('manifest-unknown', [
                assertion('c2pa.ingredient', 'not a map'),
            ])),
        ],
        [
            'asercja bez pudełka cbor',
            (): Buffer => store(buildManifest('manifest-unknown', [
                jumbf('c2pa.ingredient'),
            ])),
        ],
    ])('nieczytelny składnik zostaje jako składnik o nieznanym formacie: %s', (
        _name: string,
        input: () => Buffer,
    ): void => {
        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(input());

        expect(result).toHaveLength(1);
        expect(result[0].ingredients).toEqual([
            {relationship: null, title: null, format: null, manifest: null},
        ]);
    });

    it('składnik z nowszą wersją etykiety jest czytany', (): void => {
        const ingredient: Map<string, CborValue> = mapOf([
            ['relationship', 'parentOf'],
            ['dc:title', 'Newer'],
            ['dc:format', 'image/webp'],
            ['activeManifest', mapOf([['url', 'self#jumbf=/c2pa/newer-label']])],
        ]);
        const manifest: Buffer = buildManifest('manifest-newer', [
            assertion('c2pa.ingredient.v4__1', ingredient),
        ]);

        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(manifest));

        expect(result[0].ingredients).toEqual([
            {relationship: 'parentOf', title: 'Newer', format: 'image/webp', manifest: 'newer-label'},
        ]);
    });

    it('ponad 64 składniki zostawiają na końcu składnik nieznany', (): void => {
        const assertions: Buffer[] = Array.from(
            {length: 65},
            (_value: unknown, index: number): Buffer => assertion('c2pa.ingredient.v3', mapOf([
                ['relationship', 'parentOf'],
                ['dc:title', `Ingredient ${index}`],
            ])),
        );
        const manifest: Buffer = buildManifest('manifest-many', assertions);

        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(manifest));

        expect(result).toHaveLength(1);
        expect(result[0].ingredients).toHaveLength(64);
        expect(result[0].ingredients[0].title).toBe('Ingredient 0');
        expect(result[0].ingredients[63]).toEqual({
            relationship: null,
            title: null,
            format: null,
            manifest: null,
        });
    });

    it('czynności z c2pa.actions.v2__1 nie giną', (): void => {
        const manifest: Buffer = buildManifest('manifest-v2', [
            actionsAssertion('c2pa.actions.v2__1', [mapOf([['action', 'c2pa.edited']])]),
        ]);

        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(manifest));

        expect(result[0].actions).toEqual([
            {action: 'c2pa.edited', when: null, softwareAgent: null, digitalSourceType: null, parameters: {}},
        ]);
    });

    it('uszkodzona asercja nie zabiera pozostałych czynności manifestu', (): void => {
        const broken: Buffer = jumbf('c2pa.actions', box('cbor', Buffer.from([0xa1, 0x61])));
        const valid: Buffer = actionsAssertion('c2pa.actions', [mapOf([['action', 'c2pa.saved']])]);
        const manifest: Buffer = buildManifest('manifest-broken', [broken, valid]);

        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(manifest));

        expect(result[0].actions.map((action: ContentCredentialAction): string => action.action)).toEqual(['c2pa.saved']);
    });

    it('nieczytelny aktywny manifest daje pustą listę, a nieczytelny starszy tylko znika', (): void => {
        const broken: Buffer = box('jumb', Buffer.from('broken'));
        const valid: Buffer = buildManifest('manifest-valid', [
            actionsAssertion('c2pa.actions', [mapOf([['action', 'c2pa.created']])]),
        ]);

        const olderBroken: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(broken, valid));
        const activeBroken: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(valid, broken));

        expect(olderBroken.map((manifest: ContentCredentialManifest): string => manifest.label))
            .toEqual(['manifest-valid']);
        expect(activeBroken).toEqual([]);
    });

    it('miliony pustych kawałków tekstu nie omijają limitu elementów', (): void => {
        const chunks: Buffer = Buffer.concat([
            Buffer.from([0x7f]),
            Buffer.alloc(200000, 0x60),
            Buffer.from([0xff]),
        ]);
        const actionMap: Buffer = Buffer.concat([cborHead(5, 1), cbor('softwareAgent'), chunks]);
        const actionsMap: Buffer = Buffer.concat([
            cborHead(5, 1),
            cbor('actions'),
            cborHead(4, 1),
            actionMap,
        ]);
        const manifest: Buffer = buildManifest('manifest-chunks', [
            jumbf('c2pa.actions', box('cbor', actionsMap)),
        ]);

        expect(ContentCredentialsReader.manifests(store(manifest))).toEqual([]);
    });

    it('sklep z setkami tysięcy pustych pudełek daje pustą listę', (): void => {
        const emptyBox: Buffer = box('free');
        const parts: Buffer[] = [jumd('c2pa')];
        for (let index: number = 0; index < 200000; index++) {
            parts.push(emptyBox);
        }
        parts.push(buildManifest('manifest-valid', [
            actionsAssertion('c2pa.actions', [mapOf([['action', 'c2pa.created']])]),
        ]));
        const storeBuffer: Buffer = box('jumb', Buffer.concat(parts));

        expect(ContentCredentialsReader.manifests(storeBuffer)).toEqual([]);
    });

    it.each([
        [
            'ucięty magazyn',
            (): Buffer => store(buildManifest(
                'manifest-cut',
                [actionsAssertion('c2pa.actions', [mapOf([['action', 'c2pa.created']])])],
            )).subarray(0, 40),
        ],
        [
            'długość pudełka poza buforem',
            (): Buffer => {
                const header: Buffer = Buffer.alloc(8);
                header.writeUInt32BE(1000, 0);
                header.write('jumb', 4, 'latin1');
                return Buffer.concat([header, Buffer.from('short')]);
            },
        ],
        [
            'pudełko o długości mniejszej niż nagłówek',
            (): Buffer => {
                const header: Buffer = Buffer.alloc(8);
                header.writeUInt32BE(4, 0);
                header.write('jumb', 4, 'latin1');
                return header;
            },
        ],
        [
            'CBOR zagnieżdżony 100 000 razy',
            (): Buffer => hostileCbor(Buffer.concat([Buffer.alloc(100000, 0x81), Buffer.from([0xf6])])),
        ],
        [
            'tablica CBOR z deklarowaną długością 2^53',
            (): Buffer => {
                const arrayHeader: Buffer = Buffer.alloc(9);
                arrayHeader[0] = 0x9b;
                arrayHeader.writeBigUInt64BE(BigInt(2 ** 53), 1);
                return hostileCbor(arrayHeader);
            },
        ],
        [
            'nieskończona mapa bez końca',
            (): Buffer => hostileCbor(Buffer.concat([Buffer.from([0xbf]), cbor('key'), cbor('value')])),
        ],
    ])('%s nie rzuca, kończy poniżej sekundy i zwraca tablicę', (_name: string, input: () => Buffer): void => {
        const start: number = Date.now();
        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(input());
        const elapsed: number = Date.now() - start;

        expect(Array.isArray(result)).toBe(true);
        expect(elapsed).toBeLessThan(1000);
    });

    it('przy 70 manifestach zostaje ostatni, czyli aktywny', (): void => {
        const manifests: Buffer[] = Array.from(
            {length: 70},
            (_value: unknown, index: number): Buffer => buildManifest(
                `manifest-${index}`,
                [actionsAssertion('c2pa.actions', [mapOf([['action', `action-${index}`]])])],
            ),
        );

        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(...manifests));

        expect(result).toHaveLength(64);
        expect(result[0].label).toBe('manifest-6');
        expect(result[result.length - 1].label).toBe('manifest-69');
    });

    it('wynik ponad 64 KB traci najstarsze manifesty, a aktywny zostaje', (): void => {
        const heavyManifest = (label: string): Buffer => buildManifest(label, [
            actionsAssertion('c2pa.actions', [
                heavyAction(`${label}-0`, `${label}-0`),
                heavyAction(`${label}-1`, `${label}-1`),
                heavyAction(`${label}-2`, `${label}-2`),
            ]),
        ]);

        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(
            heavyManifest('manifest-old'),
            heavyManifest('manifest-middle'),
            heavyManifest('manifest-active'),
        ));

        expect(result.map((manifest: ContentCredentialManifest): string => manifest.label))
            .toEqual(['manifest-active']);
        expect(utf8Size(result)).toBeLessThanOrEqual(65536);
    });

    it('sam aktywny manifest ponad 64 KB traci najstarsze czynności i mieści się w limicie', (): void => {
        const actions: Map<string, CborValue>[] = Array.from(
            {length: 5},
            (_value: unknown, index: number): Map<string, CborValue> => heavyAction(`action-${index}`, `param-${index}`),
        );
        const manifest: Buffer = buildManifest('manifest-active', [actionsAssertion('c2pa.actions', actions)]);

        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(manifest));

        expect(result).toHaveLength(1);
        const remaining: string[] = result[0].actions.map((action: ContentCredentialAction): string => action.action);
        expect(remaining).not.toContain('action-0');
        expect(remaining[remaining.length - 1]).toBe('action-4');
        expect(utf8Size(result)).toBeLessThanOrEqual(65536);
    });

    it('sam aktywny manifest ponad 64 KB po czynnościach traci składniki od końca', (): void => {
        const ingredients: Buffer[] = Array.from(
            {length: 40},
            (_value: unknown, index: number): Buffer => assertion('c2pa.ingredient.v3', heavyIngredient(index)),
        );
        const manifest: Buffer = buildManifest('manifest-active', ingredients);

        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(manifest));

        expect(result).toHaveLength(1);
        expect(result[0].ingredients.length).toBeGreaterThan(0);
        expect(result[0].ingredients[0].title).toContain('ingredient-0-');
        expect(result[0].ingredients.some((ingredient: ContentCredentialIngredient): boolean =>
            ingredient.title !== null && ingredient.title.startsWith('ingredient-39-')))
            .toBe(false);
        expect(utf8Size(result)).toBeLessThanOrEqual(65536);
    });

    it('znak NUL i para surogatów przecięta limitem długości nie trafiają do wyniku', (): void => {
        const splitSurrogate: string = `${'a'.repeat(299)}😀tail`;
        const action: Map<string, CborValue> = mapOf([
            ['action', splitSurrogate],
            ['softwareAgent', 'Example\0Generator'],
        ]);
        const manifest: Buffer = buildManifest('manifest-text', [actionsAssertion('c2pa.actions', [action])]);

        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(manifest));
        const parsedAction: ContentCredentialAction = result[0].actions[0];

        expect(parsedAction.action).toBe('a'.repeat(299));
        expect(parsedAction.softwareAgent).toBe('ExampleGenerator');
        const serialized: string = JSON.stringify(result);
        expect(serialized).not.toContain('\\u0000');
        expect(serialized).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    });

    it('klucz __proto__ w parametrach nie zmienia prototypu', (): void => {
        const parameters: Map<string, CborValue> = new Map<string, CborValue>([
            ['__proto__', 'polluted'],
            ['safe', 'value'],
        ]);
        const action: Map<string, CborValue> = mapOf([
            ['action', 'c2pa.created'],
            ['parameters', parameters],
        ]);
        const manifest: Buffer = buildManifest('manifest-proto', [actionsAssertion('c2pa.actions', [action])]);

        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(manifest));
        const parsed: Record<string, string> = result[0].actions[0].parameters;

        expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
        expect(parsed.safe).toBe('value');
        expect(Object.prototype).not.toHaveProperty('polluted');
    });

    it('wyczerpanie wspólnego limitu 100 000 elementów CBOR zwraca pustą listę', (): void => {
        const many: CborValue[] = Array.from({length: 60000}, (): number => 0);
        const assertionWithMany = (): Buffer => assertion('c2pa.actions', mapOf([['actions', many]]));
        const result: ContentCredentialManifest[] = ContentCredentialsReader.manifests(store(
            buildManifest('manifest-first', [assertionWithMany()]),
            buildManifest('manifest-second', [assertionWithMany()]),
        ));

        expect(result).toEqual([]);
    });
});
