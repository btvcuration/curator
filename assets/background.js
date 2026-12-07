// background.js (v4.0 - RACE Admin v2 지원)

const RACE_V2_ORIGIN = "http://1.255.152.46:5630";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function buildRaceV2Url(type, title) {
    return `${RACE_V2_ORIGIN}/v2/?root=${encodeURIComponent(type)}&title=${encodeURIComponent(title)}`;
}

// --- Helper: RACE Admin v2 /mgmt/ REST API 조회 (브라우저 세션 쿠키 사용) ---
function parseRaceLookup(type, name, data) {
    const fields = {
        Reference: ["reference", "referenceTitle", "panelLists", "panelTitle"],
        Panel: ["panel", "title", "blockLists", "blockTitle"],
        Block: ["block", "blockTitle"]
    };
    const spec = fields[type];
    if (!spec || !data || data.status?.code !== 0) {
        throw new Error(`RACE 서버 조회 실패 (${type}: ${name})`);
    }
    const entity = data[spec[0]];
    if (!Object.prototype.hasOwnProperty.call(data, spec[0])) {
        if (data.size === 0 && Object.keys(data).every((k) => ["status", "size"].includes(k))) {
            return { found: false, entity: null, links: [] };
        }
        throw new Error(`RACE 조회 응답에 항목 정보가 없습니다 (${name})`);
    }
    if (!entity || typeof entity[spec[1]] !== "string" ||
        entity[spec[1]].trim().toLowerCase() !== name.trim().toLowerCase()) {
        throw new Error(`RACE 조회 응답 이름이 일치하지 않습니다 (${name})`);
    }
    let links = [];
    if (type === "Reference" || type === "Panel") {
        const items = entity[spec[2]];
        if (!Array.isArray(items)) {
            throw new Error(`연결 목록을 확인하지 못했습니다 (${name})`);
        }
        links = [...items]
            .filter((item) => item && typeof item[spec[3]] === "string" && item[spec[3]].trim())
            .sort((a, b) => (Number(a.sortSeq) || 0) - (Number(b.sortSeq) || 0))
            .map((item) => item[spec[3]].trim());
    }
    return { found: true, entity, links };
}

async function fetchRaceEntity(type, name) {
    const routes = { Reference: "references", Panel: "panels", Block: "blocks" };
    const route = routes[type];
    const cleanName = String(name || "").trim();
    if (!route || !cleanName || /[\u0000-\u001f\u007f]/.test(cleanName)) {
        throw new Error(`잘못된 RACE ID 형식입니다: ${name}`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
        const response = await fetch(
            `${RACE_V2_ORIGIN}/mgmt/${route}/${encodeURIComponent(cleanName)}/`,
            {
                method: "GET",
                credentials: "include",
                cache: "no-store",
                redirect: "error",
                signal: controller.signal
            }
        );

        if (response.status === 401 || response.status === 403) {
            throw new Error("RACE Admin v2 로그인이 필요합니다. 브라우저에서 RACE Admin v2에 로그인한 뒤 다시 시도해 주세요.");
        }

        let data;
        try {
            data = await response.json();
        } catch (err) {
            if (err.name === "AbortError") throw err;
            throw new Error(`RACE 응답을 읽지 못했습니다 (HTTP ${response.status}). RACE Admin v2 로그인 상태를 확인해 주세요.`);
        }

        const missingSpecs = {
            Block: { code: 2003, message: "블럭 정보가 없습니다.", entity: "block" },
            Panel: { code: 1004, message: "패널 정보가 없습니다.", entity: "panel" }
        };
        const missing = missingSpecs[type];
        if (
            missing &&
            [200, 500].includes(response.status) &&
            data?.status?.code === missing.code &&
            data.status.message === missing.message &&
            !Object.prototype.hasOwnProperty.call(data, missing.entity)
        ) {
            return { found: false, entity: null, links: [] };
        }

        if (response.status !== 200) {
            throw new Error(`RACE 조회 실패 (HTTP ${response.status}: ${cleanName})`);
        }
        return parseRaceLookup(type, cleanName, data);
    } catch (error) {
        if (error.name === "AbortError") {
            throw new Error(`RACE 서버 응답 시간이 초과되었습니다 (${cleanName})`);
        }
        if (/Failed to fetch|NetworkError|redirect/i.test(String(error.message || ""))) {
            throw new Error("RACE Admin v2 서버 연결 또는 로그인 세션 확인에 실패했습니다. VPN 및 RACE Admin v2 로그인 상태를 확인해 주세요.");
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

// --- Helper: 입력된 RACE ID에서 편집·빌드 실행 계획 수립 ---
// 정책:
//  - .block 입력: 해당 블록만 레이블 편집 + 성수/수유 빌드 (상위 레퍼런스 자동 빌드 안 함)
//  - .race 입력: 연결된 블록(들) 레이블 편집(1번 블록) + 모든 블록 빌드 → 마지막에 레퍼런스 빌드
//  - 확장자 없는 입력: .block 먼저 조회 후 없으면 .race로 자동 판별
async function resolveRacePlan(rawTargetId) {
    const raw = String(rawTargetId || "").trim();
    if (!raw) throw new Error("RACE ID가 비어 있습니다.");

    const buildFromReference = async (refTitle) => {
        const refSnap = await fetchRaceEntity("Reference", refTitle);
        if (!refSnap.found) {
            throw new Error(`RACE에서 레퍼런스를 찾지 못했습니다: ${refTitle}`);
        }
        const blockIds = [];
        const seen = new Set();
        for (const panelTitle of refSnap.links) {
            const panelSnap = await fetchRaceEntity("Panel", panelTitle);
            if (!panelSnap.found) {
                throw new Error(`연결된 패널을 찾지 못했습니다: ${panelTitle}`);
            }
            for (const bTitle of panelSnap.links) {
                if (!seen.has(bTitle)) {
                    seen.add(bTitle);
                    blockIds.push(bTitle);
                }
            }
        }
        if (!blockIds.length) {
            throw new Error(`레퍼런스(${refTitle})에 연결된 블록이 없습니다.`);
        }
        const primaryBlock = await fetchRaceEntity("Block", blockIds[0]);
        if (!primaryBlock.found) {
            throw new Error(`연결된 블록을 조회하지 못했습니다: ${blockIds[0]}`);
        }
        return {
            inputType: "Reference",
            raceId: refTitle,
            editBlockId: blockIds[0],
            currentBlockLabel: String(primaryBlock.entity?.blockLabel || "").trim(),
            blockIds,
            isMultiBlock: blockIds.length > 1,
            buildTargets: [
                ...blockIds.map((title) => ({ type: "Block", title })),
                { type: "Reference", title: refTitle }
            ]
        };
    };

    const buildFromBlock = async (blockTitle) => {
        const blockSnap = await fetchRaceEntity("Block", blockTitle);
        if (!blockSnap.found) {
            throw new Error(`RACE에서 블록을 찾지 못했습니다: ${blockTitle}`);
        }
        return {
            inputType: "Block",
            raceId: null,
            editBlockId: blockTitle,
            currentBlockLabel: String(blockSnap.entity?.blockLabel || "").trim(),
            blockIds: [blockTitle],
            isMultiBlock: false,
            buildTargets: [{ type: "Block", title: blockTitle }]
        };
    };

    if (/\.race$/i.test(raw)) return buildFromReference(raw);
    if (/\.block$/i.test(raw)) return buildFromBlock(raw);

    // 확장자 없는 구버전 프리셋 호환 (.block 우선 → .race 폴백)
    const blockTry = await fetchRaceEntity("Block", `${raw}.block`);
    if (blockTry.found) {
        return {
            inputType: "Block",
            raceId: null,
            editBlockId: `${raw}.block`,
            currentBlockLabel: String(blockTry.entity?.blockLabel || "").trim(),
            blockIds: [`${raw}.block`],
            isMultiBlock: false,
            buildTargets: [{ type: "Block", title: `${raw}.block` }]
        };
    }
    const refTry = await fetchRaceEntity("Reference", `${raw}.race`);
    if (refTry.found) {
        return buildFromReference(`${raw}.race`);
    }
    throw new Error(`RACE에서 '${raw}' (.block / .race) 항목을 찾지 못했습니다. 프리셋의 RACE ID를 확인해 주세요.`);
}

// --- Helper: 탭 로딩 완료 및 URL 일치 대기 ---
function waitForTabUrl(tabId, expectedUrl, timeout = 30000) {
    return new Promise((resolve, reject) => {
        let done = false;
        let timer;
        const finish = (err) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            chrome.tabs.onUpdated.removeListener(onUpdated);
            chrome.tabs.onRemoved.removeListener(onRemoved);
            if (err) reject(err);
            else resolve();
        };
        const inspect = async () => {
            try {
                const tab = await chrome.tabs.get(tabId);
                if (done) return;
                if (tab.url && /\/login(?:\/|\?|$)/i.test(tab.url)) {
                    return finish(new Error("RACE Admin v2 로그인 화면으로 이동했습니다. 로그인 후 다시 시도해 주세요."));
                }
                if (tab.status === "complete" && tab.url === expectedUrl) {
                    finish();
                }
            } catch (err) {
                finish(err);
            }
        };
        const onUpdated = (id) => {
            if (id === tabId) inspect();
        };
        const onRemoved = (id) => {
            if (id === tabId) finish(new Error("RACE 작업 탭이 닫혔습니다."));
        };
        chrome.tabs.onUpdated.addListener(onUpdated);
        chrome.tabs.onRemoved.addListener(onRemoved);
        timer = setTimeout(() => finish(new Error(`RACE 화면 로딩 시간 초과: ${expectedUrl}`)), timeout);
        inspect();
    });
}

// --- Page Isolated-World Helper: MutationObserver 기반 이벤트 대기 ---
function installRaceWaitHelper() {
    globalThis.__aiCuratorWaitFor = (read, message, timeout = 20000, guard = () => {}) =>
        new Promise((resolve, reject) => {
            const start = performance.now();
            let done = false;
            let observer;
            let deadline;
            let watchdog;
            const events = ["input", "change", "transitionend", "animationend", "visibilitychange"];
            const finish = (error, value) => {
                if (done) return;
                done = true;
                observer?.disconnect();
                clearTimeout(deadline);
                clearInterval(watchdog);
                events.forEach((ev) => document.removeEventListener(ev, onEvent, true));
                window.removeEventListener("pagehide", onLeave);
                if (error) reject(error);
                else resolve(value);
            };
            const check = () => {
                if (done) return;
                try {
                    guard();
                    if (performance.now() - start >= timeout) {
                        return finish(new Error(message));
                    }
                    const result = read();
                    if (result) finish(null, result);
                } catch (err) {
                    finish(err);
                }
            };
            const onEvent = () => check();
            const onLeave = () => finish(new Error("RACE 작업 화면이 닫히거나 이동했습니다."));
            observer = new MutationObserver(() => check());
            observer.observe(document.documentElement, {
                subtree: true,
                childList: true,
                attributes: true,
                characterData: true
            });
            events.forEach((ev) => document.addEventListener(ev, onEvent, true));
            window.addEventListener("pagehide", onLeave);
            deadline = setTimeout(() => finish(new Error(message)), timeout);
            watchdog = setInterval(() => check(), 800);
            check();
        });
}

async function runPageScript(tabId, func, args = []) {
    await chrome.scripting.executeScript({
        target: { tabId },
        func: installRaceWaitHelper
    });
    const res = await chrome.scripting.executeScript({
        target: { tabId },
        func,
        args
    });
    return res?.[0]?.result;
}

// --- Page Function: RACE v2 블록 편집 팝업에서 '블록 레이블' 수정 ---
async function v2EditBlockLabelPage(expectedUrl, blockId, newLabel) {
    const norm = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const visible = (el) =>
        el &&
        el.isConnected &&
        el.getClientRects().length > 0 &&
        getComputedStyle(el).visibility !== "hidden" &&
        !el.closest("#race-unified-panel, #race-clone-workspace, #race-clone-name-dialog");
    const guard = () => {
        if (location.href !== expectedUrl) {
            throw new Error("블록 편집 중 작업 화면 주소가 변경되었습니다.");
        }
    };
    const wait = (read, message, timeout = 20000) =>
        globalThis.__aiCuratorWaitFor(read, message, timeout, guard);
    const one = (items, message) => {
        const found = [...items].filter(visible);
        if (found.length > 1) throw new Error(message);
        return found[0] || null;
    };
    const buttons = (root, text) =>
        [...root.querySelectorAll("button")].filter(
            (el) => visible(el) && !el.disabled && norm(el.textContent) === text
        );
    const setNativeValue = (el, value) => {
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(el, value);
        else el.value = value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
    };

    try {
        guard();
        if ([...document.querySelectorAll('[role="dialog"]')].some(visible)) {
            throw new Error("이미 열려 있는 팝업이 있습니다.");
        }

        // 1. '블록 편집' 버튼 클릭
        const editBtn = await wait(
            () => one(buttons(document, "블록 편집"), "'블록 편집' 버튼이 여러 개입니다."),
            "'블록 편집' 버튼을 찾지 못했습니다. (로그인 또는 권한 상태를 확인해 주세요.)"
        );
        editBtn.click();

        // 2. 편집 팝업 대기
        const dialog = await wait(
            () => one(document.querySelectorAll('[role="dialog"]'), "편집 팝업이 여러 개입니다."),
            "블록 편집 팝업이 열리지 않았습니다."
        );

        const fieldCol = (labelText) => {
            const targetNorm = labelText.replace(/\s/g, "");
            const labels = [...dialog.querySelectorAll(".v-col")].filter(
                (el) => visible(el) && norm(el.textContent).replace(/[\s*]/g, "") === targetNorm
            );
            if (labels.length !== 1) return null;
            const next = labels[0].nextElementSibling;
            return next?.classList.contains("v-col") ? next : null;
        };

        // 3. 팝업의 블록 타이틀이 대상 블록과 일치하는지 검증
        await wait(() => {
            const col = fieldCol("블록 타이틀");
            const inputs = [...(col?.querySelectorAll('input[type="text"], input:not([type])') || [])].filter(visible);
            return inputs.length === 1 && norm(inputs[0].value).toLowerCase() === norm(blockId).toLowerCase();
        }, `편집 팝업의 블록 타이틀이 대상(${blockId})과 일치하지 않습니다.`);

        // 4. '블록 레이블' 입력칸 탐색 (v2 .v-col 우선 → label/placeholder/aria-label 폴백)
        const findLabelInput = () => {
            const isTextInput = (el) =>
                visible(el) &&
                !el.disabled &&
                !el.readOnly &&
                el.getAttribute("role") !== "combobox" &&
                el.type !== "hidden" &&
                el.type !== "checkbox" &&
                el.type !== "radio";

            const col = fieldCol("블록 레이블");
            if (col) {
                const colInputs = [...col.querySelectorAll('input, textarea')].filter(isTextInput);
                if (colInputs.length === 1) return colInputs[0];
            }

            for (const lbl of dialog.querySelectorAll("label")) {
                if (!visible(lbl) || norm(lbl.textContent).replace(/[\s*]/g, "") !== "블록레이블") continue;
                const byId = lbl.htmlFor && document.getElementById(lbl.htmlFor);
                if (byId && dialog.contains(byId) && isTextInput(byId)) return byId;
                const fieldWrap = lbl.closest(".v-field, .v-input");
                if (fieldWrap) {
                    const found = [...fieldWrap.querySelectorAll("input, textarea")].filter(isTextInput);
                    if (found.length === 1) return found[0];
                }
            }

            const attrMatches = [
                ...dialog.querySelectorAll(
                    'input[placeholder*="블록 레이블"], input[aria-label*="블록 레이블"], textarea[placeholder*="블록 레이블"], textarea[aria-label*="블록 레이블"]'
                )
            ].filter(isTextInput);
            if (attrMatches.length === 1) return attrMatches[0];
            return null;
        };

        const labelInput = await wait(findLabelInput, "편집 팝업에서 '블록 레이블' 입력칸을 찾지 못했습니다.");
        labelInput.focus();
        setNativeValue(labelInput, newLabel);
        await wait(() => labelInput.value === newLabel, "새 블록 레이블 입력이 반영되지 않았습니다.");

        // 5. '변경' 버튼 클릭 (v2는 별도 2차 확인창 없이 즉시 저장)
        const saveBtn = await wait(() => {
            const changeBtns = buttons(dialog, "변경");
            if (changeBtns.length === 1) return changeBtns[0];
            const storeBtns = buttons(dialog, "저장");
            if (storeBtns.length === 1) return storeBtns[0];
            return null;
        }, "편집 팝업의 '변경' 버튼을 찾지 못했습니다.");

        guard();
        saveBtn.click();

        // 팝업이 닫힐 때까지 대기 (최대 10초)
        try {
            await wait(() => !visible(dialog), "편집 팝업 닫힘 대기", 10000);
        } catch {
            // 서버 응답 검증은 background의 /mgmt/blocks GET 폴링으로 최종 판정
        }
        return { ok: true, submitted: true };
    } catch (error) {
        return { ok: false, submitted: false, error: error.message };
    }
}

// --- Page Function: RACE v2 성수 / 수유 빌드 요청 (통합 마스터 v2 검증 패턴) ---
async function v2BuildSitePage(expectedUrl, site) {
    const visible = (el) =>
        el &&
        el.isConnected &&
        el.getClientRects().length > 0 &&
        getComputedStyle(el).visibility !== "hidden" &&
        !el.closest("#race-unified-panel, #race-clone-workspace, #race-clone-name-dialog");
    const norm = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const guard = () => {
        if (location.href !== expectedUrl) {
            throw new Error("빌드 작업 중 탭 주소가 변경되었습니다.");
        }
    };
    const until = (test, message, timeout = 20000) =>
        globalThis.__aiCuratorWaitFor(test, message, timeout, guard);
    const notices = () =>
        [...document.querySelectorAll('.v-snackbar__content[role="status"]')].filter(
            (el) => visible(el) && !!el.closest(".v-overlay--active, .v-snackbar--active")
        );

    let approved = false;
    try {
        guard();
        // 이전 작업(저장 또는 직전 국사 빌드)의 스낵바 알림이 사라질 때까지 대기
        await until(() => !notices().length, "이전 알림이 남아 있어 새 빌드 요청을 구분할 수 없습니다.", 25000);
        if ([...document.querySelectorAll('[role="dialog"]')].some(visible)) {
            throw new Error("이미 열려 있는 팝업이 있어 빌드를 시작할 수 없습니다.");
        }

        // 1. '성수 빌드' 또는 '수유 빌드' 버튼 클릭
        const buildBtn = await until(() => {
            const matches = [...document.querySelectorAll("button")].filter(
                (el) => visible(el) && !el.disabled && norm(el.textContent) === `${site} 빌드`
            );
            return matches.length === 1 && matches[0];
        }, `'${site} 빌드' 버튼을 찾지 못했습니다.`);
        buildBtn.click();

        // 2. 승인 다이얼로그(.v-card > .app-dialog__text) 국사·문구 확인
        const card = await until(() => {
            const cards = [...document.querySelectorAll(".v-card")].filter(
                (el) => visible(el) && el.querySelector(".app-dialog__text")
            );
            if (cards.length > 1) throw new Error("빌드 승인창이 여러 개 열렸습니다.");
            if (!cards.length) return false;
            const text = norm(cards[0].querySelector(".app-dialog__text").textContent);
            if (!text.startsWith(`${site}에서 빌드합니다.`) || !text.includes("빌드를 시작하겠습니까?")) {
                throw new Error(`승인창의 국사 또는 문구가 요청(${site})과 다릅니다: ${text}`);
            }
            return cards[0];
        }, `${site} 빌드 승인창을 확인하지 못했습니다.`);

        // 3. 승인창의 '확인' 버튼 클릭 (v2에서는 '예'가 아니라 '확인')
        const confirms = [...card.querySelectorAll("button")].filter(
            (el) => visible(el) && !el.disabled && norm(el.textContent) === "확인"
        );
        if (confirms.length !== 1) {
            throw new Error(`${site} 빌드 승인('확인') 버튼을 하나로 확인하지 못했습니다.`);
        }
        guard();
        if (notices().length) {
            throw new Error("빌드 승인 직전에 다른 알림이 나타났습니다.");
        }
        approved = true;
        confirms[0].click();

        // 4. 스낵바 '빌드를 요청했습니다.' 접수 확인
        // 참고: 승인('확인') 클릭 이후 RACE 게이트웨이 지연으로 TimeoutError 스낵바가 떠도
        // 백엔드에는 요청이 이미 접수되었을 수 있으므로, 중복 재요청 없이 경고로 기록하고 다음 국사/레퍼런스 빌드를 계속 진행
        try {
            const noticeResult = await until(() => {
                const fresh = notices();
                if (!fresh.length) return false;
                const texts = fresh.map((el) => norm(el.textContent));
                if (texts.some((t) => t === "빌드를 요청했습니다.")) {
                    return { status: "ok" };
                }
                const joined = texts.join(" / ");
                if (/timeout|시간\s*초과/i.test(joined)) {
                    return { status: "timeout", warning: joined };
                }
                throw new Error("서버 안내: " + joined);
            }, `${site} 빌드 요청 접수 알림 대기 초과(30초)`, 30000);

            if (noticeResult?.status === "timeout") {
                return { ok: true, approved: true, warning: noticeResult.warning };
            }
            return { ok: true, approved: true };
        } catch (waitErr) {
            if (approved && /대기 초과|timeout/i.test(String(waitErr?.message || ""))) {
                return { ok: true, approved: true, warning: waitErr.message };
            }
            throw waitErr;
        }
    } catch (error) {
        return { ok: false, approved, error: error.message };
    }
}

// --- Helper: RACE v2 대상 1건에 대해 성수 → 수유 빌드 순차 실행 ---
// 통합 마스터 v2와 동일하게 각 (항목, 국사)마다 깨끗한 새 작업 탭을 열어
// 탭 재사용(tabs.update) 시 발생하는 SPA 로딩 경합 및 이전 스낵바 잔류 문제를 원천 차단
async function runV2BuildTarget(item) {
    const url = buildRaceV2Url(item.type, item.title);
    const siteResults = [];

    for (const site of ["성수", "수유"]) {
        console.log(`▶ [RACE v2] ${item.type} (${item.title}) - ${site} 빌드 요청`);
        let workTab = null;
        try {
            workTab = await chrome.tabs.create({ url, active: false });
            await waitForTabUrl(workTab.id, url);
            const res = await runPageScript(workTab.id, v2BuildSitePage, [url, site]);
            if (!res?.ok) {
                throw new Error(`[${item.title} / ${site}] ${res?.error || "빌드 요청 실패"}`);
            }
            if (res.warning) {
                console.warn(`⚠️ [RACE v2] ${item.type} (${item.title}) - ${site}: ${res.warning} (계속 진행)`);
                siteResults.push(`${site}(⚠️ ${res.warning})`);
            } else {
                console.log(`✅ [RACE v2] ${item.type} (${item.title}) - ${site} 빌드 요청 완료`);
                siteResults.push(`${site}(✓)`);
            }
        } finally {
            if (workTab) {
                await chrome.tabs.remove(workTab.id).catch(() => {});
            }
        }
    }
    return siteResults;
}

// --- Helper: 알림 표시 (탭 닫힘 등 예외 무시) ---
async function notifyOnTab(tabId, message) {
    try {
        await chrome.scripting.executeScript({
            target: { tabId },
            args: [message],
            func: (msg) => alert(msg)
        });
    } catch (e) {
        console.error("[AI Curator] 알림 표시 실패:", e, message);
    }
}

// --- Main Orchestrator: EUXP 완료 후 RACE Admin v2 업데이트 ---
async function runRaceV2Update(data) {
    const rawRaceId = String(data?.targetRaceId || "").trim();
    const newBlockTitle = String(data?.blockTitle || "").trim();
    if (!rawRaceId) return;

    let tab = null;
    try {
        // [STEP 1] /mgmt/ API로 대상 검증 및 Block/Reference 실행 계획 수립
        const plan = await resolveRacePlan(rawRaceId);
        console.log("✅ [RACE v2] 실행 계획 수립 완료:", plan);

        const firstUrl = buildRaceV2Url("Block", plan.editBlockId);
        tab = await chrome.tabs.create({ url: firstUrl, active: true });
        await waitForTabUrl(tab.id, firstUrl);

        // [STEP 2] 블록 레이블 변경 (값이 있고 기존과 다를 때만 실행 + API 반영 검증)
        let labelStatus = "변경 생략(빈 타이틀)";
        if (newBlockTitle) {
            if (plan.currentBlockLabel === newBlockTitle) {
                console.log(`ℹ️ [RACE v2] 블록 레이블이 이미 동일함: ${newBlockTitle}`);
                labelStatus = `이미 동일 ('${newBlockTitle}')`;
            } else {
                console.log(`▶ [RACE v2] 블록 레이블 변경 시도: ${plan.editBlockId} → '${newBlockTitle}'`);
                const editRes = await runPageScript(tab.id, v2EditBlockLabelPage, [
                    firstUrl,
                    plan.editBlockId,
                    newBlockTitle
                ]);
                if (!editRes?.ok && !editRes?.submitted) {
                    throw new Error(`블록 레이블 편집 실패: ${editRes?.error || "알 수 없는 오류"}`);
                }

                // /mgmt/blocks API 폴링으로 실제 서버 저장 반영 검증
                let verified = false;
                for (let attempt = 0; attempt < 20; attempt++) {
                    try {
                        const saved = await fetchRaceEntity("Block", plan.editBlockId);
                        if (saved.found && String(saved.entity?.blockLabel || "").trim() === newBlockTitle) {
                            verified = true;
                            break;
                        }
                    } catch {
                        // 일시적 조회 오류는 재시도
                    }
                    await sleep(500);
                }
                if (!verified) {
                    throw new Error(
                        `블록 레이블('${newBlockTitle}') 저장 반영을 서버에서 확인하지 못했습니다. 중복 빌드를 막기 위해 중단합니다.`
                    );
                }
                console.log(`✅ [RACE v2] 블록 레이블 저장 검증 완료: ${plan.editBlockId}`);
                labelStatus = `변경 완료 ('${newBlockTitle}')`;
            }
        }

        // [STEP 3] 성수/수유 빌드 순차 실행 (각 항목·국사별 전용 백그라운드 탭 사용)
        //  - Block 단독 입력: 해당 Block만 성수/수유 빌드
        //  - Reference 입력: 연결된 Block(들) 성수/수유 빌드 → Reference 성수/수유 빌드
        const completedBuilds = [];
        let hasTimeoutWarning = false;
        for (const target of plan.buildTargets) {
            const siteResults = await runV2BuildTarget(target);
            if (siteResults.some((s) => s.includes("⚠️"))) hasTimeoutWarning = true;
            completedBuilds.push(
                `${target.type === "Reference" ? "레퍼런스" : "블록"}: ${target.title} [${siteResults.join(" / ")}]`
            );
        }

        // [STEP 4] 레퍼런스 대상이면 최종 화면을 레퍼런스 상세로 열어두고 완료 알림 표시
        if (plan.raceId) {
            const finalUrl = buildRaceV2Url("Reference", plan.raceId);
            const finalTab = await chrome.tabs.create({ url: finalUrl, active: true });
            await waitForTabUrl(finalTab.id, finalUrl);
            if (tab) await chrome.tabs.remove(tab.id).catch(() => {});
            tab = finalTab;
        }

        const multiNote = plan.isMultiBlock
            ? `\n※ 다중 블록 레퍼런스입니다. 1번 블록(${plan.editBlockId})의 레이블만 변경했고, 연결된 블록 ${plan.blockIds.length}개와 레퍼런스를 모두 빌드 요청했습니다.`
            : "";
        const timeoutNote = hasTimeoutWarning
            ? `\n⚠️ 일부 국사에서 서버 응답 지연(TimeoutError)이 발생했으나, 요청은 전송된 상태이므로 중복 방지를 위해 재요청하지 않고 나머지 빌드를 계속 진행했습니다.`
            : "";
        await notifyOnTab(
            tab.id,
            `✨ [AI Curator] EUXP 주입 및 RACE v2 업데이트 요청 완료!\n\n` +
            `- 블록 레이블(${plan.editBlockId}): ${labelStatus}\n` +
            `- 성수/수유 빌드 요청 (${completedBuilds.length}건):\n  · ${completedBuilds.join("\n  · ")}` +
            `${timeoutNote}${multiNote}\n\n` +
            `※ 실제 빌드 완료 여부는 시뮬레이터(/v2/simulator) 또는 키바나에서 확인해 주세요.`
        );
    } catch (error) {
        console.error("❌ [RACE v2] 자동화 중단:", error);
        if (!tab) {
            tab = await chrome.tabs.create({ url: `${RACE_V2_ORIGIN}/v2/`, active: true });
            await sleep(1500);
        }
        await notifyOnTab(
            tab.id,
            `❌ [AI Curator] RACE v2 자동화가 중단되었습니다.\n\n사유: ${error.message}\n\n(EUXP 편성 주입은 이미 완료되었습니다. 필요 시 RACE Admin v2 로그인 상태를 확인해 주세요.)`
        );
    }
}

// --- Message Router ---
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    // 1. EUXP 탭 열고 주입
    if (request.type === "OPEN_EUXP_AND_UPLOAD") {
        const euxpUrl = "https://euxp.skbroadband.com:8443/menu/libmen/libMen.do";
        chrome.tabs.create({ url: euxpUrl }, (tab) => {
            if (chrome.runtime.lastError || !tab) {
                console.error("❌ [EUXP] 탭 생성 실패:", chrome.runtime.lastError?.message);
                sendResponse({ ok: false, error: chrome.runtime.lastError?.message || "tab_create_failed" });
                return;
            }
            sendResponse({ ok: true, version: "4.0.3", tabId: tab.id });
            setTimeout(() => {
                chrome.tabs.sendMessage(tab.id, {
                    type: "EXECUTE_EUXP_AUTOMATION",
                    data: request.data.data
                });
            }, 4000);
        });
        return true;
    }

    // 2. EUXP 완료 -> RACE Admin v2 순차 프로세스 실행
    if (request.type === "EUXP_COMPLETED") {
        const data = request.data;

        // 주입 완료된 EUXP 탭 닫기
        if (sender.tab && sender.tab.id) {
            chrome.tabs.remove(sender.tab.id).catch(() => {});
        }

        if (data?.targetRaceId && String(data.targetRaceId).trim() !== "") {
            runRaceV2Update(data);
        }
    }
});
