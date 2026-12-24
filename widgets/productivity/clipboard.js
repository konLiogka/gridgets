import St from 'gi://St';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import { getGridgetsDataDir, loadJsonFromFileAsync, resolveExplicitFontFamily, resolveWidgetForegroundColor, resolveWidgetSurfaces, resolveChildCornerRadius, resolveAccentColor, cssColorToRgba, DEFAULT_CHILD_CORNER_RADIUS_PX, saveJsonToFile, resolveWidgetCornerRadius, GRID_GAP_PX } from '../../utils/widgetUtils.js';
import { TYPOGRAPHY_SIZE, TYPOGRAPHY_WEIGHT, TEXT_OPACITY, clampWidgetScale, createWidgetMetrics } from '../../utils/typography.js';
import { relativeTimeFromIso } from '../../utils/feedText.js';
import {
    createWidgetContainer,
    registerWidgetCleanup,
    attachResponsiveScaler,    
    startPollingTimer,
    connectTimerCleanup,
} from '../../shell/widgetUIUtils.js';
import { isActorDestroyed } from '../../utils/actorLifecycle.js';

const MAX_HISTORY_LENGTH = 25;
const PREVIEW_CHARS = 200;
const TEXT_MIME_TYPES = ['text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain', 'STRING'];
const IMAGE_MIME_TYPES = Object.freeze({
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
});

const BASE_TITLE_FONT_SIZE = TYPOGRAPHY_SIZE.metadata;
const BASE_ITEM_FONT_SIZE = TYPOGRAPHY_SIZE.compact;
const BASE_META_FONT_SIZE = TYPOGRAPHY_SIZE.metadata;
const BASE_BADGE_FONT_SIZE = TYPOGRAPHY_SIZE.metadata;
const BASE_COUNT_FONT_SIZE = TYPOGRAPHY_SIZE.metadata;
const BASE_SEARCH_FONT_SIZE = TYPOGRAPHY_SIZE.label;
const BASE_SECTION_FONT_SIZE = TYPOGRAPHY_SIZE.metadata;

const ITEM_RADIUS_PX = DEFAULT_CHILD_CORNER_RADIUS_PX;
const ITEM_PADDING_V_PX = 7;
const ITEM_PADDING_H_PX = 9;
const ITEM_SPACING_PX = 8;
const LIST_SPACING_PX = 6;
const CONTENT_PADDING_PX = 12;
const HEADER_PADDING_V_PX = 10;
const HEADER_PADDING_H_PX = 14;
const HEADER_BORDER_WIDTH_PX = 1;

const BADGE_SIZE_PX = 30;
const BADGE_RADIUS_PX = 10;
const SEARCH_FIELD_RADIUS_PX = 10;
const SEARCH_FIELD_PADDING_V_PX = 7;
const SEARCH_FIELD_PADDING_H_PX = 10;
const SEARCH_ICON_SIZE_PX = 16;
const SEARCH_FIELD_MARGIN_PX = 10;
const PIN_ICON_SIZE_PX = 14;
const PIN_PADDING_PX = 4;
const PIN_HOVER_ALPHA = 0.18;
const COUNT_PILL_PADDING_H_PX = 10;
const COUNT_PILL_PADDING_V_PX = 4;
const PILL_RADIUS_PX = 9999;

const REF_WIDTH_PX = 240;
const REF_HEIGHT_PX = 160;
// The list grows by footprint, not by text: every preset renders at the scale the middle
// tier would, so switching to a bigger size fits more rows instead of bigger rows. These
// mirror the clipboard Medium footprint in the size table and must move with it, or a
// smaller preset keeps the larger tier's text and shows fewer rows than it has room for.
const MIDDLE_PRESET_COLS = 6;
const MIDDLE_PRESET_ROWS = 7;
// The title alone tracks the footprint: a touch smaller than usual on Small, larger on
// Medium and Large, so it reads as a heading without the body text growing with it.
const TITLE_BOOST = 1.1;
const CLUTTER_OPACITY_OPAQUE = 255;
const BADGE_TINT_ALPHA = 0.18;

const URL_PATTERN = /^(https?:\/\/|www\.)\S+$/i;
const NUMBER_PATTERN = /^[\d\s.,+\-]+$/;

const ITEM_TYPE_META = Object.freeze({
    text: { label: 'Text', glyph: 'Aa' },
    number: { label: 'Number', glyph: '#' },
    link: { label: 'Link', glyph: '↗' },
    image: { label: 'Image', glyph: '' },
});

// One tint per content kind so a glance tells text from a number from a link. Text keeps
// the theme accent; the other two are fixed because there is no per-role accent to borrow.
const ITEM_TYPE_COLORS = Object.freeze({
    number: '#c88800',
    link: '#3584e4',
});

function classifyClipboardText(text) {
    const trimmed = text.trim();
    if (URL_PATTERN.test(trimmed))
        return 'link';
    if (NUMBER_PATTERN.test(trimmed) && /\d/.test(trimmed))
        return 'number';
    return 'text';
}

/** Compact "5m ago"/"now" label for a stored timestamp; empty when it is not a number. */
function relativeTimeLabel(timestamp) {
    if (!Number.isFinite(timestamp))
        return '';
    return relativeTimeFromIso(new Date(timestamp).toISOString(), { compact: true });
}

/** The scale a footprint renders at, mirroring gridGeometry's cell-and-gap sizing. */
function scaleForFootprint(cols, rows, cellSize) {
    const footprintWidth = (cols * cellSize) + ((cols - 1) * GRID_GAP_PX);
    const footprintHeight = (rows * cellSize) + ((rows - 1) * GRID_GAP_PX);
    return clampWidgetScale(Math.min(footprintWidth / REF_WIDTH_PX, footprintHeight / REF_HEIGHT_PX));
}

export function createClipboardNode(config, width, height, xPosition, yPosition) {
    const fontFamily = resolveExplicitFontFamily(config);
    const fontCss = fontFamily ? `font-family: ${fontFamily}; ` : '';
    const textColor = resolveWidgetForegroundColor(config);
    const { card, highlight } = resolveWidgetSurfaces(config);
    const accentHex = resolveAccentColor(config);
    const container = createWidgetContainer(config, width, height, xPosition, yPosition);
    const maxHistory = config.maxHistory || MAX_HISTORY_LENGTH;
    const maxTextBytes = (config.maxTextKb || 100) * 1024;
    const maxImageBytes = (config.maxImageMb || 10) * 1024 * 1024;
    const saveImages = config.saveImages !== false;

    // `config.width`/`height` are this widget's grid span, so its cell pitch gives the
    // middle-tier scale to hold; the ratio keeps that density when the grid reflows.
    const presetCols = config.width || MIDDLE_PRESET_COLS;
    const presetRows = config.height || MIDDLE_PRESET_ROWS;
    const cellSize = Math.max(1, (width - ((presetCols - 1) * GRID_GAP_PX)) / presetCols);
    const middleScale = scaleForFootprint(MIDDLE_PRESET_COLS, MIDDLE_PRESET_ROWS, cellSize);
    const fontScaleRatio = middleScale / scaleForFootprint(presetCols, presetRows, cellSize);

    let currentScale = middleScale;
    let searchQuery = '';

    const contentBox = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        x_expand: true,
        y_expand: true,
    });

    const borderRadius = resolveWidgetCornerRadius(config);
    const headerBox = new St.BoxLayout({
        orientation: Clutter.Orientation.HORIZONTAL,
        x_align: Clutter.ActorAlign.FILL,
        style: `padding: ${HEADER_PADDING_V_PX}px ${HEADER_PADDING_H_PX}px;`
            + `background-color: ${card};`
            + `border-radius: ${borderRadius}px ${borderRadius}px 0 0;`
            + `border-bottom: ${HEADER_BORDER_WIDTH_PX}px solid ${highlight};`,
    });

    const headerLabel = new St.Label({
        text: 'Clipboard History',
        style: `${fontCss}color: ${textColor};`,
        opacity: Math.round(CLUTTER_OPACITY_OPAQUE * TEXT_OPACITY.secondary),
        y_align: Clutter.ActorAlign.CENTER,
        x_expand: true,
    });

    const countPill = new St.BoxLayout({
        orientation: Clutter.Orientation.HORIZONTAL,
        y_align: Clutter.ActorAlign.CENTER,
    });
    const countLabel = new St.Label({
        text: '0 items',
        style: `${fontCss}color: ${textColor};`,
        opacity: Math.round(CLUTTER_OPACITY_OPAQUE * TEXT_OPACITY.secondary),
        y_align: Clutter.ActorAlign.CENTER,
    });
    countPill.add_child(countLabel);

    headerBox.add_child(headerLabel);
    headerBox.add_child(countPill);
    contentBox.add_child(headerBox);

    const searchEntry = new St.Entry({
        hint_text: 'Search history',
        can_focus: true,
        x_expand: true,
    });
    searchEntry.primary_icon = new St.Icon({
        icon_name: 'system-search-symbolic',
        style: `color: ${textColor};`,
    });
    // The hint actor carries a theme color of its own that ignores the entry's color, so a
    // light theme leaves the placeholder too pale to read on the field; pin it to the fg.
    searchEntry.get_hint_actor().set_style(`color: ${cssColorToRgba(textColor, TEXT_OPACITY.secondary)};`);
    searchEntry.clutter_text.connect('text-changed', () => {
        searchQuery = searchEntry.get_text().trim().toLowerCase();
        renderClipboardItems();
    });
    // The shell leaves key focus on an entry when the press lands elsewhere, so watch the
    // stage during capture and drop focus whenever the press is outside the field. Capture
    // runs before any actor consumes the event, so this also catches desktop and shell clicks.
    const stageFocusId = global.stage.connect('captured-event', (_stage, event) => {
        if (event.type() !== Clutter.EventType.BUTTON_PRESS)
            return Clutter.EVENT_PROPAGATE;
        const focus = global.stage.get_key_focus();
        if (!focus || !searchEntry.contains(focus))
            return Clutter.EVENT_PROPAGATE;
        const target = event.get_source();
        if (target && searchEntry.contains(target))
            return Clutter.EVENT_PROPAGATE;
        global.stage.set_key_focus(null);
        // Drop the query with the focus, so an abandoned search does not keep filtering.
        if (searchEntry.get_text() !== '')
            searchEntry.set_text('');
        return Clutter.EVENT_PROPAGATE;
    });
    registerWidgetCleanup(container, () => global.stage.disconnect(stageFocusId));
    contentBox.add_child(searchEntry);

    const itemContainer = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        x_expand: true,
        y_expand: true,
    });

    const scrollView = new St.ScrollView({
        style_class: 'vfade',
        x_expand: true,
        y_expand: true,
    });
    scrollView.set_policy(St.PolicyType.NEVER, St.PolicyType.EXTERNAL);
    scrollView.set_child(itemContainer);
    const scrollArea = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        x_expand: true,
        y_expand: true,
    });
    scrollArea.add_child(scrollView);
    contentBox.add_child(scrollArea);
    container.add_child(contentBox);

    const baseDir = getGridgetsDataDir('clipboard');
    const clipboardFilePath = GLib.build_filenamev([
        baseDir,
        `clipboard-${config.id}.json`
    ]);
    const imageDir = GLib.build_filenamev([baseDir, `images-${config.id}`]);
    GLib.mkdir_with_parents(imageDir, 0o700);
    const imageFile = (entry) => Gio.File.new_for_path(GLib.build_filenamev([imageDir, entry.file]));

    const state = {
        clipboardHistory: [],
        loaded: false,
    };

    const systemClipboard = St.Clipboard.get_default();
    const saveHistory = () => saveJsonToFile(clipboardFilePath, { history: state.clipboardHistory });
    // Images are matched by checksum, text by its content.
    const entryKey = (entry) => entry.type === 'image' ? `image:${entry.hash}` : `text:${entry.text}`;

    /** Old files stored bare strings; give each one a timestamp so it still renders. */
    const normalizeEntry = (saved) => {
        const entry = typeof saved === 'string' ? { text: saved } : saved;
        if (!entry)
            return null;
        const common = {
            timestamp: Number.isFinite(entry.timestamp) ? entry.timestamp : Date.now(),
            pinned: entry.pinned === true,
        };
        if (entry.type === 'image' && entry.file && entry.hash) {
            return {
                type: 'image', file: entry.file, hash: entry.hash,
                mime: entry.mime, size: entry.size, text: '', ...common,
            };
        }
        if (typeof entry.text !== 'string')
            return null;
        if (entry.text.length > maxTextBytes && !common.pinned)
            return null;
        return { text: entry.text, ...common };
    };

    const trimHistory = () => {
        const history = state.clipboardHistory;
        while (history.length > maxHistory) {
            const staleIndex = history.findLastIndex(item => !item.pinned);
            if (staleIndex < 0)
                break;
            const [stale] = history.splice(staleIndex, 1);
            if (stale.type === 'image') {
                imageFile(stale).delete_async(GLib.PRIORITY_DEFAULT, null, (file, result) => {
                    try {
                        file.delete_finish(result);
                    } catch (error) {
                        console.warn(`Clipboard: could not delete image: ${error.message}`);
                    }
                });
            }
        }
    };

    const addEntry = (newEntry) => {
        const history = state.clipboardHistory;
        const key = entryKey(newEntry);
        if (history.length > 0 && entryKey(history[0]) === key)
            return;

        const index = history.findIndex(item => entryKey(item) === key);
        let entry = newEntry;
        if (index > -1) {
            [entry] = history.splice(index, 1);
            entry.timestamp = newEntry.timestamp;
        }
        history.unshift(entry);

        trimHistory();
        saveHistory();
        renderClipboardItems();
    };
    
    const storeImage = (bytes, mime) => {
        const hash = GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, bytes);
        if (state.clipboardHistory[0]?.hash === hash) return;
        const entry = {
            type: 'image',
            file: `${hash}.${IMAGE_MIME_TYPES[mime]}`,
            hash,
            mime,
            size: bytes.get_size(),
            text: '',
            timestamp: Date.now(),
            pinned: false,
        };
        imageFile(entry).replace_contents_bytes_async(
            bytes, null, false, Gio.FileCreateFlags.PRIVATE, null, (file, result) => {
                try {
                    file.replace_contents_finish(result);
                } catch (error) {
                    console.warn(`Clipboard: could not save image: ${error.message}`);
                    return;
                }
                if (!isActorDestroyed(container))
                    addEntry(entry);
            });
    };

    const captureClipboard = () => {
        if (isActorDestroyed(container) || !state.loaded) return;
        const available = systemClipboard.get_mimetypes(St.ClipboardType.CLIPBOARD);
        const textMime = TEXT_MIME_TYPES.find(mime => available.includes(mime));
        const mimeType = textMime
            || (saveImages ? Object.keys(IMAGE_MIME_TYPES).find(mime => available.includes(mime)) : null);
        if (!mimeType) return;

        systemClipboard.get_content(St.ClipboardType.CLIPBOARD, mimeType, (_clipboard, bytes) => {
            if (isActorDestroyed(container) || !bytes) return;
            const size = bytes.get_size();
            if (size === 0 || size > (textMime ? maxTextBytes : maxImageBytes)) return;

            if (!textMime) {
                storeImage(bytes, mimeType);
                return;
            }
            const text = new TextDecoder().decode(bytes.get_data());
            if (text.trim() !== '')
                addEntry({ text, timestamp: Date.now(), pinned: false });
        });
    };

    loadJsonFromFileAsync(clipboardFilePath, (savedData, loadError) => {
        if (isActorDestroyed(container)) return;
        if (savedData && Array.isArray(savedData.history)) {
            state.clipboardHistory = savedData.history.map(normalizeEntry).filter(Boolean);
            renderClipboardItems();
        }
        if (!loadError) {
            trimHistory();
            saveHistory();
            renderClipboardItems();
        }

        state.loaded = true;
        captureClipboard();
    });

    const copyEntry = (entry) => {
        if (entry.type !== 'image') {
            systemClipboard.set_text(St.ClipboardType.CLIPBOARD, entry.text);
            return;
        }
        imageFile(entry).load_contents_async(null, (file, result) => {
            try {
                const [, contents] = file.load_contents_finish(result);
                systemClipboard.set_content(St.ClipboardType.CLIPBOARD, entry.mime, GLib.Bytes.new(contents));
            } catch (error) {
                console.warn(`Clipboard: could not read image: ${error.message}`);
            }
        });
    };

    const togglePin = (entry) => {
        entry.pinned = entry.pinned !== true;
        saveHistory();
        renderClipboardItems();
    };

    // Copying an entry reuses it rather than pushing a second one: it moves to the front
    // with a fresh timestamp, and the clipboard listener then sees it as already latest.
    const promoteEntry = (entry) => {
        entry.timestamp = Date.now();
        const index = state.clipboardHistory.indexOf(entry);
        if (index > 0) {
            state.clipboardHistory.splice(index, 1);
            state.clipboardHistory.unshift(entry);
        }
        saveHistory();
        renderClipboardItems();
    };

    const buildItemRow = (entry, itemRadius) => {
        const { px } = createWidgetMetrics(currentScale);
        const typeId = entry.type === 'image' ? 'image' : classifyClipboardText(entry.text);
        const meta = ITEM_TYPE_META[typeId];
        const badgeColor = ITEM_TYPE_COLORS[typeId] || accentHex;

        const itemPadding = `${px(ITEM_PADDING_V_PX)}px ${px(ITEM_PADDING_H_PX)}px`;
        const itemNormalStyle = `padding: ${itemPadding}; border-radius: ${itemRadius}px;`
            + `background-color: ${card};`;
        const itemHoverStyle = `padding: ${itemPadding}; border-radius: ${itemRadius}px;`
            + `background-color: ${highlight};`;

        // Built as a button so a click anywhere on the row, labels included, copies the
        // entry, the same way the app launcher's tiles take their clicks.
        const rowButton = new St.Button({
            reactive: true,
            can_focus: true,
            x_expand: true,
            style: itemNormalStyle,
        });
        const row = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            style: `spacing: ${px(ITEM_SPACING_PX)}px;`,
        });
        rowButton.set_child(row);

        rowButton.connect('enter-event', () => {
            rowButton.style = itemHoverStyle;
            return Clutter.EVENT_PROPAGATE;
        });
        rowButton.connect('leave-event', () => {
            rowButton.style = itemNormalStyle;
            return Clutter.EVENT_PROPAGATE;
        });

        const badgeSize = px(BADGE_SIZE_PX);
        if (typeId === 'image') {
            // St loads and scales the thumbnail from the saved file.
            row.add_child(new St.Icon({
                gicon: Gio.FileIcon.new(imageFile(entry)),
                icon_size: badgeSize,
                y_align: Clutter.ActorAlign.CENTER,
            }));
        } else {
            const badge = new St.BoxLayout({
                orientation: Clutter.Orientation.HORIZONTAL,
                y_align: Clutter.ActorAlign.CENTER,
                style: `background-color: ${cssColorToRgba(badgeColor, BADGE_TINT_ALPHA)};`
                    + `border-radius: ${px(BADGE_RADIUS_PX)}px;`
                    + `width: ${badgeSize}px; height: ${badgeSize}px;`,
            });
            const badgeGlyph = new St.Label({
                text: meta.glyph,
                style: `${fontCss}color: ${badgeColor};`
                    + `font-size: ${px(BASE_BADGE_FONT_SIZE)}px;`
                    + `font-weight: ${TYPOGRAPHY_WEIGHT.bold};`,
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            badge.add_child(badgeGlyph);
            row.add_child(badge);
        }

        const textColumn = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const titleLabel = new St.Label({
            // Only lay out a short preview; the full text stays in the entry.
            text: typeId === 'image'
                ? `Image (${GLib.format_size(entry.size || 0)})`
                : entry.text.slice(0, PREVIEW_CHARS).replace(/\s+/g, ' '),
            style: `${fontCss}color: ${textColor}; font-size: ${px(BASE_ITEM_FONT_SIZE)}px;`,
            x_expand: true,
        });
        titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        textColumn.add_child(titleLabel);

        const subtitle = `${meta.label} \u00b7 ${relativeTimeLabel(entry.timestamp)}`.replace(/\s+\u00b7\s*$/, '');
        const subtitleLabel = new St.Label({
            text: subtitle,
            style: `${fontCss}color: ${textColor}; font-size: ${px(BASE_META_FONT_SIZE)}px;`,
            opacity: Math.round(CLUTTER_OPACITY_OPAQUE * TEXT_OPACITY.metadata),
        });
        textColumn.add_child(subtitleLabel);

        row.add_child(textColumn);

        // A pinned row keeps the pin lit in the accent; an unpinned one shows it faint so
        // it reads as an action waiting to be taken. Hovering fills a rounded chip behind
        // it, since the row's own hover highlight sits underneath and would hide the icon.
        const pinPadding = px(PIN_PADDING_PX);
        const pinRadius = px(ITEM_RADIUS_PX);
        const pinNormalStyle = `padding: ${pinPadding}px; border-radius: ${pinRadius}px;`
            + `background-color: transparent;`;
        const pinHoverStyle = `padding: ${pinPadding}px; border-radius: ${pinRadius}px;`
            + `background-color: ${cssColorToRgba(accentHex, PIN_HOVER_ALPHA)};`;

        const pinButton = new St.Button({
            child: new St.Icon({
                icon_name: 'view-pin-symbolic',
                icon_size: px(PIN_ICON_SIZE_PX),
                style: `color: ${entry.pinned ? accentHex : textColor};`,
            }),
            reactive: true,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: pinNormalStyle,
        });
        const setPinOpacity = () => {
            pinButton.child.opacity = entry.pinned
                ? CLUTTER_OPACITY_OPAQUE
                : Math.round(CLUTTER_OPACITY_OPAQUE * TEXT_OPACITY.disabled);
        };
        setPinOpacity();
        pinButton.connect('enter-event', () => {
            pinButton.style = pinHoverStyle;
            pinButton.child.opacity = CLUTTER_OPACITY_OPAQUE;
            return Clutter.EVENT_PROPAGATE;
        });
        pinButton.connect('leave-event', () => {
            pinButton.style = pinNormalStyle;
            setPinOpacity();
            return Clutter.EVENT_PROPAGATE;
        });
        pinButton.connect('clicked', () => togglePin(entry));
        row.add_child(pinButton);

        rowButton.connect('clicked', () => {
            copyEntry(entry);
            // Deferred: rebuilding the list destroys this row mid-event.
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                if (!isActorDestroyed(container))
                    promoteEntry(entry);
                return GLib.SOURCE_REMOVE;
            });
        });

        return rowButton;
    };

    const buildSectionHeader = (label) => {
        const { px } = createWidgetMetrics(currentScale);
        const headerLabel = new St.Label({
            text: label.toUpperCase(),
            style: `${fontCss}color: ${textColor};`
                + `font-size: ${px(BASE_SECTION_FONT_SIZE)}px;`
                + `font-weight: ${TYPOGRAPHY_WEIGHT.semibold};`,
            opacity: Math.round(CLUTTER_OPACITY_OPAQUE * TEXT_OPACITY.metadata),
        });
        return headerLabel;
    };

    const renderClipboardItems = () => {
        if (isActorDestroyed(container)) return;
        const { px } = createWidgetMetrics(currentScale);
        itemContainer.destroy_all_children();

        const total = state.clipboardHistory.length;
        countLabel.text = total === 1 ? '1 item' : `${total} items`;

        if (total === 0) {
            const emptyLabel = new St.Label({
                text: 'No history yet.',
                style: `${fontCss}color: ${textColor}; font-size: ${px(BASE_ITEM_FONT_SIZE)}px;`,
                opacity: Math.round(CLUTTER_OPACITY_OPAQUE * TEXT_OPACITY.secondary),
            });
            itemContainer.add_child(emptyLabel);
            return;
        }

        const matchesSearch = (entry) => !searchQuery
            || (entry.type === 'image' ? 'image' : entry.text.toLowerCase()).includes(searchQuery);
        const pinnedEntries = state.clipboardHistory.filter(entry => entry.pinned && matchesSearch(entry));
        const recentEntries = state.clipboardHistory.filter(entry => !entry.pinned && matchesSearch(entry));

        if (pinnedEntries.length === 0 && recentEntries.length === 0) {
            const noMatchLabel = new St.Label({
                text: 'No matches.',
                style: `${fontCss}color: ${textColor}; font-size: ${px(BASE_ITEM_FONT_SIZE)}px;`,
                opacity: Math.round(CLUTTER_OPACITY_OPAQUE * TEXT_OPACITY.secondary),
            });
            itemContainer.add_child(noMatchLabel);
            return;
        }

        const itemRadius = resolveChildCornerRadius(ITEM_RADIUS_PX, currentScale);
        if (pinnedEntries.length > 0) {
            itemContainer.add_child(buildSectionHeader('Pinned'));
            pinnedEntries.forEach(entry => itemContainer.add_child(buildItemRow(entry, itemRadius)));
        }
        if (recentEntries.length > 0) {
            if (pinnedEntries.length > 0)
                itemContainer.add_child(buildSectionHeader('Recent'));
            recentEntries.forEach(entry => itemContainer.add_child(buildItemRow(entry, itemRadius)));
        }
    };

    renderClipboardItems();
    if (config.clipboardBackend === 'polling') {
        startPollingTimer(captureClipboard, 1000, state);
        connectTimerCleanup(container, state);
    } else {
        const selection = global.display.get_selection();
        const ownerChangedId = selection.connect('owner-changed', (_selection, selectionType) => {
            if (selectionType === Meta.SelectionType.SELECTION_CLIPBOARD)
                captureClipboard();
        });
        registerWidgetCleanup(container, () => selection.disconnect(ownerChangedId));
    }

    function applyScale(scale) {
        currentScale = scale;
        const { px } = createWidgetMetrics(scale);
        // `scale` is the middle-tier density every row uses; the title alone leans by the
        // widget's column span, so Small shrinks it and Medium/Large grow it.
        const titleFontSize = px(BASE_TITLE_FONT_SIZE * (presetCols / MIDDLE_PRESET_COLS) * TITLE_BOOST);
        headerLabel.set_style(`${fontCss}color: ${textColor}; font-size: ${titleFontSize}px; font-weight: ${TYPOGRAPHY_WEIGHT.bold};`);
        countLabel.set_style(`${fontCss}color: ${textColor}; font-size: ${px(BASE_COUNT_FONT_SIZE)}px; font-weight: ${TYPOGRAPHY_WEIGHT.medium};`);
        countPill.set_style(`background-color: ${highlight}; border-radius: ${PILL_RADIUS_PX}px;`
            + `padding: ${px(COUNT_PILL_PADDING_V_PX)}px ${px(COUNT_PILL_PADDING_H_PX)}px;`);
        searchEntry.primary_icon.icon_size = px(SEARCH_ICON_SIZE_PX);
        searchEntry.set_style(`background-color: ${highlight}; color: ${textColor};`
            + `font-size: ${px(BASE_SEARCH_FONT_SIZE)}px;`
            + `border-radius: ${px(SEARCH_FIELD_RADIUS_PX)}px;`
            + `padding: ${px(SEARCH_FIELD_PADDING_V_PX)}px ${px(SEARCH_FIELD_PADDING_H_PX)}px;`
            + `margin: ${px(SEARCH_FIELD_MARGIN_PX)}px ${px(CONTENT_PADDING_PX)}px;`);
        scrollArea.set_style(`padding: ${px(CONTENT_PADDING_PX)}px;`);
        itemContainer.set_style(`spacing: ${px(LIST_SPACING_PX)}px;`);
        renderClipboardItems();
    }

    applyScale(middleScale);
    attachResponsiveScaler(container, REF_WIDTH_PX, REF_HEIGHT_PX, (scale) => {
        if (isActorDestroyed(container)) return;
        applyScale(clampWidgetScale(scale * fontScaleRatio));
    });

    return container;
}
