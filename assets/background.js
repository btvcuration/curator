// background.js (v5.1 - RACE Admin v2 Pure REST API + Live Progress HUD + MV3 Keep-Alive)

const EXT_VERSION = "5.2";
const RACE_V2_ORIGIN = "http://1.255.152.46:5630";
// RACE Admin v2 성수(mgmt_ssu) 프록시는 30초에 504 Gateway Time-out을 반환하고
// 웹 프론트엔드 자체도 10초 타임아웃 후 비동기 접수 완료로 간주함.
// 15초 대기로 수유(4~6초 COMPLETED)는 즉시 확인하고, 성수 지연(15초/504)은 요청 접수 처리 후 다음 단계로 원활히 진행.
const BUILD_TIMEOUT_MS = 15000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function buildRaceV2Url(type, title) {
    return `${RACE_V2_ORIGIN}/v2/?root=${encodeURIComponent(type)}&title=${encodeURIComponent(title)}`;
}

// --- Helper: RACE Admin v2 session 쿠키에서 Race-Bearer 토큰 & 로그인 ID(email) 추출 ---
async function getRaceSession() {
    if (!chrome.cookies || !chrome.cookies.get) {
        throw new Error("확장 프로그램에 cookies 권한이 없습니다. 최신 버전(v5.1)으로 다시 로드해 주세요.");
    }
    const cookie = await chrome.cookies.get({
        url: `${RACE_V2_ORIGIN}/`,
        name: "session"
    });
    if (!cookie || !cookie.value) {
        throw new Error(
            "RACE Admin v2 로그인 세션이 없습니다.\nChrome에서 RACE Admin v2(http://1.255.152.46:5630/v2/)에 로그인한 뒤 다시 시도해 주세요."
        );
    }
    let decoded;
    try {
        const raw = decodeURIComponent(cookie.value);
        decoded = JSON.parse(atob(raw));
    } catch {
        try {
            decoded = JSON.parse(atob(cookie.value));
        } catch {
            throw new Error("RACE Admin v2 세션 쿠키 형식을 해석하지 못했습니다. RACE Admin v2에 다시 로그인해 주세요.");
        }
    }
    const token = String(decoded?.token || "").trim();
    const email = String(decoded?.email || "").trim();
    if (!token || !email) {
        throw new Error("RACE Admin v2 로그인 토큰이 유효하지 않습니다. 다시 로그인해 주세요.");
    }
    return { token, email, role: decoded?.role || "" };
}

// --- Helper: RACE Admin v2 /mgmt/ GET 조회 ---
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
    if (
        !entity ||
        typeof entity[spec[1]] !== "string" ||
        entity[spec[1]].trim().toLowerCase() !== name.trim().toLowerCase()
    ) {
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

async function fetchRaceEntity(type, name, session = null) {
    const routes = { Reference: "references", Panel: "panels", Block: "blocks" };
    const route = routes[type];
    const cleanName = String(name || "").trim();
    if (!route || !cleanName || /[\u0000-\u001f\u007f]/.test(cleanName)) {
        throw new Error(`잘못된 RACE ID 형식입니다: ${name}`);
    }

    const headers = { "Content-Type": "application/json;charset=UTF-8" };
    if (session?.token) headers["Race-Bearer"] = session.token;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        const response = await fetch(
            `${RACE_V2_ORIGIN}/mgmt/${route}/${encodeURIComponent(cleanName)}/`,
            {
                method: "GET",
                credentials: "include",
                cache: "no-store",
                redirect: "error",
                headers,
                signal: controller.signal
            }
        );

        if (response.status === 401 || response.status === 403) {
            throw new Error("RACE Admin v2 로그인 세션이 만료되었습니다. 다시 로그인해 주세요.");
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
            throw new Error("RACE Admin v2 서버 연결에 실패했습니다. 사내망/VPN 및 로그인 상태를 확인해 주세요.");
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

// --- Helper: 입력된 RACE ID에서 편집·빌드 실행 계획 수립 ---
// 정책:
//  - .block 입력: 해당 블록만 레이블 편집 + 수유/성수 빌드 (상위 레퍼런스 자동 빌드 안 함)
//  - .race 입력: 연결된 블록(들) 레이블 편집(1번 블록) + 모든 블록 빌드 → 마지막에 레퍼런스 빌드
//  - 확장자 없는 입력: .block 먼저 조회 후 없으면 .race로 자동 판별
async function resolveRacePlan(rawTargetId, session) {
    const raw = String(rawTargetId || "").trim();
    if (!raw) throw new Error("RACE ID가 비어 있습니다.");

    const buildFromReference = async (refTitle) => {
        const refSnap = await fetchRaceEntity("Reference", refTitle, session);
        if (!refSnap.found) {
            throw new Error(`RACE에서 레퍼런스를 찾지 못했습니다: ${refTitle}`);
        }
        const blockIds = [];
        const seen = new Set();
        for (const panelTitle of refSnap.links) {
            const panelSnap = await fetchRaceEntity("Panel", panelTitle, session);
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
        const primaryBlock = await fetchRaceEntity("Block", blockIds[0], session);
        if (!primaryBlock.found) {
            throw new Error(`연결된 블록을 조회하지 못했습니다: ${blockIds[0]}`);
        }
        return {
            inputType: "Reference",
            raceId: refTitle,
            editBlockId: blockIds[0],
            primaryBlockEntity: primaryBlock.entity,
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
        const blockSnap = await fetchRaceEntity("Block", blockTitle, session);
        if (!blockSnap.found) {
            throw new Error(`RACE에서 블록을 찾지 못했습니다: ${blockTitle}`);
        }
        return {
            inputType: "Block",
            raceId: null,
            editBlockId: blockTitle,
            primaryBlockEntity: blockSnap.entity,
            currentBlockLabel: String(blockSnap.entity?.blockLabel || "").trim(),
            blockIds: [blockTitle],
            isMultiBlock: false,
            buildTargets: [{ type: "Block", title: blockTitle }]
        };
    };

    if (/\.race$/i.test(raw)) return buildFromReference(raw);
    if (/\.block$/i.test(raw)) return buildFromBlock(raw);

    // 확장자 없는 구버전 프리셋 호환 (.block 우선 → .race 폴백)
    const blockTry = await fetchRaceEntity("Block", `${raw}.block`, session);
    if (blockTry.found) {
        return {
            inputType: "Block",
            raceId: null,
            editBlockId: `${raw}.block`,
            primaryBlockEntity: blockTry.entity,
            currentBlockLabel: String(blockTry.entity?.blockLabel || "").trim(),
            blockIds: [`${raw}.block`],
            isMultiBlock: false,
            buildTargets: [{ type: "Block", title: `${raw}.block` }]
        };
    }
    const refTry = await fetchRaceEntity("Reference", `${raw}.race`, session);
    if (refTry.found) {
        return buildFromReference(`${raw}.race`);
    }
    throw new Error(`RACE에서 '${raw}' (.block / .race) 항목을 찾지 못했습니다. 프리셋의 RACE ID를 확인해 주세요.`);
}

// --- API 1: 블록 레이블 수정 (PUT /mgmt/blocks/{blockTitle}/) ---
function buildBlockUpdatePayload(entity, newLabel, userName) {
    const sortType = entity.sortType ?? "DEFAULT";
    const rcmdType = entity.rcmdType ?? "EUXP";
    return {
        blockType: entity.blockType ?? "LAYOUT",
        blockLabel: newLabel,
        aiBlockName: Boolean(entity.aiBlockName),
        blockPreviewInfo: entity.blockPreviewInfo ?? "",
        rcmdType,
        sortType,
        sortValue: sortType === "PPM_START_DATE" ? (entity.sortValue ?? null) : null,
        shufflePos: Number(entity.shufflePos) || 0,
        srcIndexName: entity.srcIndexName ?? "",
        srcSubIndexName: entity.srcSubIndexName ?? "DEFAULT",
        rankPeopleIndex: rcmdType === "U2P" ? (Number(entity.rankPeopleIndex) || 0) : 0,
        targetStbModel: entity.targetStbModel ?? "DEFAULT",
        dagFl: entity.dagFl ?? "DEFAULT",
        startPos: Number(entity.startPos) || 0,
        ccfNum: Number(entity.ccfNum) || 0,
        itemNum: Number(entity.itemNum) || 0,
        minItemNum: Number(entity.minItemNum) || 0,
        ccfSourceItemNum: Number(entity.ccfSourceItemNum) || 0,
        pvrPos: Number(entity.pvrPos) || 0,
        comment: entity.comment ?? "",
        filterTitle: entity.filterTitle ?? "",
        extraJson: entity.extraJson ?? "",
        hiddenYn: entity.hiddenYn ?? "N",
        status: entity.status ?? "active",
        userName
    };
}

async function updateRaceBlockLabelApi(blockTitle, entity, newLabel, session) {
    const payload = buildBlockUpdatePayload(entity, newLabel, session.email);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
        const response = await fetch(
            `${RACE_V2_ORIGIN}/mgmt/blocks/${encodeURIComponent(blockTitle)}/`,
            {
                method: "PUT",
                credentials: "include",
                cache: "no-store",
                redirect: "error",
                headers: {
                    "Content-Type": "application/json;charset=UTF-8",
                    "Race-Bearer": session.token
                },
                body: JSON.stringify(payload),
                signal: controller.signal
            }
        );

        if (response.status === 401 || response.status === 403) {
            throw new Error("블록 수정 권한이 없거나 RACE Admin v2 로그인이 만료되었습니다.");
        }
        if (!response.ok) {
            throw new Error(`블록 레이블 수정 실패 (HTTP ${response.status})`);
        }
        const data = await response.json();
        if (data?.status?.code !== 0) {
            throw new Error(`블록 레이블 수정 API 오류 (code: ${data?.status?.code}, ${data?.status?.message || ""})`);
        }

        const verified = await fetchRaceEntity("Block", blockTitle, session);
        if (!verified.found || String(verified.entity?.blockLabel || "").trim() !== newLabel) {
            throw new Error(`블록 레이블('${newLabel}')이 서버에 정상 반영되지 않았습니다.`);
        }
        return true;
    } catch (error) {
        if (error.name === "AbortError") {
            throw new Error(`블록 레이블 수정 API 응답 시간 초과 (${blockTitle})`);
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

// --- API 2: 수유 / 성수 빌드 직접 호출 (POST /mgmt_{suy|ssu}/build/{blocks|references}/{title}/) ---
function formatBatchStartTime(startVal) {
    const s = String(startVal || "");
    if (!/^\d{14}$/.test(s)) return "";
    return `${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`;
}

async function triggerRaceBuildApi(item, siteKey, siteLabel) {
    const resource = item.type === "Reference" ? "references" : "blocks";
    const url = `${RACE_V2_ORIGIN}/mgmt_${siteKey}/build/${resource}/${encodeURIComponent(item.title)}/`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BUILD_TIMEOUT_MS);

    try {
        const response = await fetch(url, {
            method: "POST",
            credentials: "include",
            cache: "no-store",
            redirect: "error",
            headers: {
                "Content-Type": "application/json;charset=UTF-8"
            },
            signal: controller.signal
        });

        if (response.status === 401 || response.status === 403) {
            throw new Error(`[${item.title} / ${siteLabel}] 인증 오류 (HTTP ${response.status})`);
        }

        // 504 Gateway Time-out: RACE 프록시(30초)가 끊겼으나 백엔드 빌드는 비동기로 진행 중
        if (response.status === 504) {
            return {
                ok: true,
                asyncAccepted: true,
                label: `${siteLabel}(✓ 요청 접수·서버 처리중)`
            };
        }

        let data = null;
        try {
            data = await response.json();
        } catch {
            // HTML 에러 페이지 등 비-JSON 응답
        }

        if (!response.ok) {
            const detail = data?.message || data?.status?.message || `HTTP ${response.status}`;
            const err = new Error(`[${item.title} / ${siteLabel}] 빌드 API 오류: ${detail}`);
            err.isDuplicateSecond = /A job instance already exists/i.test(String(detail));
            throw err;
        }

        const resultStr = String(data?.result || "").toUpperCase();
        const batchTime = formatBatchStartTime(data?.jobParameter?.parameters?.start?.value);
        if (resultStr && !["COMPLETED", "STARTED", "STARTING"].includes(resultStr)) {
            return {
                ok: true,
                warning: `${resultStr}${batchTime ? ` ${batchTime}` : ""}`,
                label: `${siteLabel}(⚠️ ${resultStr})`
            };
        }
        return {
            ok: true,
            asyncAccepted: false,
            warning: null,
            label: `${siteLabel}(✓${batchTime ? ` ${batchTime}` : ""})`
        };
    } catch (error) {
        if (error.name === "AbortError") {
            // 15초 내 동기 응답 미도착 → RACE Admin v2 웹 UI(10초 타임아웃)와 동일하게 비동기 요청 접수로 처리
            return {
                ok: true,
                asyncAccepted: true,
                label: `${siteLabel}(✓ 요청 접수·서버 처리중)`
            };
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

// 대상 1건에 대해 수유(mgmt_suy, 빠름) → 2초 대기 → 성수(mgmt_ssu, 비동기/지연) 순차 호출
// 이유: 1) 성수/수유가 Spring Batch start=YYYYMMDDHHMMSS 초 단위 키를 공유하므로 반드시 2초 이상 간격 필요
//       2) 수유를 먼저 완료 확인한 뒤 성수 요청을 보내면 진행 상황이 즉각 보이고 전체 소요시간도 안정적
async function runRaceBuildTargetApi(item, onStepUpdate) {
    const results = [];
    const sites = [
        ["suy", "수유"],
        ["ssu", "성수"]
    ];
    for (let i = 0; i < sites.length; i++) {
        const [siteKey, siteLabel] = sites[i];
        if (i > 0) await sleep(2000);
        if (onStepUpdate) onStepUpdate(siteLabel, "running");
        console.log(`▶ [RACE API] ${item.type} (${item.title}) - ${siteLabel} 빌드 호출`);
        let res;
        try {
            res = await triggerRaceBuildApi(item, siteKey, siteLabel);
        } catch (err) {
            if (err?.isDuplicateSecond) {
                console.warn(`⚠️ [RACE API] ${item.title} / ${siteLabel} 초 단위 키 충돌 → 2초 후 1회 재시도`);
                await sleep(2000);
                res = await triggerRaceBuildApi(item, siteKey, siteLabel);
            } else {
                throw err;
            }
        }
        console.log(`✅ [RACE API] ${item.type} (${item.title}) - ${res.label}`);
        if (onStepUpdate) onStepUpdate(siteLabel, "done", res.label);
        results.push(res);
    }
    return results;
}

// --- Helper: RACE Admin v2 탭 실시간 진행 HUD 주입 (시각적 진행 표시 + MV3 Keep-Alive 겸용) ---
function renderHudInPage(hudState) {
    const ID = "ai-curator-race-hud";
    let root = document.getElementById(ID);
    if (!root) {
        root = document.createElement("div");
        root.id = ID;
        root.style.cssText =
            "position:fixed;top:16px;right:16px;z-index:2147483647;width:360px;max-width:calc(100vw - 32px);" +
            "font-family:'Pretendard','Malgun Gothic',sans-serif;font-size:12px;line-height:1.5;" +
            "background:#ffffff;color:#1e293b;border-radius:16px;box-shadow:0 16px 40px rgba(15,23,42,0.22);" +
            "border:1px solid #cbd5e1;overflow:hidden;";
        document.body.appendChild(root);
    }

    const palette =
        hudState.status === "done"
            ? { bg: "#059669", badge: "완료" }
            : hudState.status === "error"
            ? { bg: "#dc2626", badge: "중단" }
            : { bg: "#4f46e5", badge: `진행 중 · ${hudState.elapsedSec || 0}초` };

    const esc = (s) =>
        String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

    const rowsHtml = (hudState.logs || [])
        .map((line) => `<div style="padding:3px 0;border-bottom:1px dashed #f1f5f9;word-break:break-all;">${esc(line)}</div>`)
        .join("");

    const footerHtml =
        hudState.status === "done" || hudState.status === "error"
            ? `<div style="display:flex;gap:8px;margin-top:10px;padding-top:8px;border-top:1px solid #e2e8f0;">
                   <button id="ai-curator-hud-sim" style="flex:1;padding:7px 10px;border-radius:10px;border:none;background:#eef2ff;color:#4338ca;font-weight:700;cursor:pointer;">시뮬레이터 열기</button>
                   <button id="ai-curator-hud-close" style="padding:7px 14px;border-radius:10px;border:none;background:#0f172a;color:#fff;font-weight:700;cursor:pointer;">닫기</button>
               </div>`
            : `<div style="margin-top:8px;font-size:11px;color:#64748b;">※ REST API로 직접 처리 중이므로 다른 창으로 이동해도 중단되지 않습니다.</div>`;

    root.innerHTML =
        `<div style="background:${palette.bg};color:#fff;padding:11px 14px;display:flex;align-items:center;justify-content:space-between;gap:8px;">` +
        `<div style="font-weight:800;font-size:13px;">🤖 AI Curator → RACE v2 (v${esc(hudState.version)})</div>` +
        `<span style="background:rgba(255,255,255,0.22);padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;">${esc(palette.badge)}</span>` +
        `</div>` +
        `<div style="padding:12px 14px;max-height:360px;overflow-y:auto;">` +
        `<div style="font-weight:700;color:#0f172a;margin-bottom:6px;">${esc(hudState.headline)}</div>` +
        `<div style="font-size:11.5px;color:#334155;">${rowsHtml}</div>` +
        `${footerHtml}` +
        `</div>`;

    const simBtn = document.getElementById("ai-curator-hud-sim");
    if (simBtn) {
        simBtn.onclick = () => {
            simBtn.disabled = true;
            simBtn.textContent = "시뮬레이터 이동 중...";
            window.postMessage(
                { type: "OPEN_RACE_SIMULATOR", targetTitle: hudState.simulatorTarget || "" },
                "*"
            );
        };
    }
    const closeBtn = document.getElementById("ai-curator-hud-close");
    if (closeBtn) closeBtn.onclick = () => root.remove();
}

async function paintRaceHud(tabId, hudState) {
    if (!tabId) return;
    try {
        await chrome.scripting.executeScript({
            target: { tabId },
            args: [hudState],
            func: renderHudInPage
        });
    } catch {
        // 탭이 아직 로딩 중이거나 닫힌 경우 무시 (API 작업은 계속 진행)
    }
}

// --- Helper: AI Curator 탭으로 진행 상황 / 최종 결과 알림 전달 ---
async function findCuratorTabId(preferredTabId) {
    if (preferredTabId) {
        try {
            const t = await chrome.tabs.get(preferredTabId);
            if (t && t.id) return t.id;
        } catch {}
    }
    try {
        const tabs = await chrome.tabs.query({ url: "*://btvcuration.github.io/curator/*" });
        if (tabs.length) return tabs[0].id;
    } catch {}
    return null;
}

async function sendProgressToCurator(curatorTabId, message) {
    const tabId = await findCuratorTabId(curatorTabId);
    if (!tabId) return;
    chrome.tabs.sendMessage(tabId, { type: "RACE_V2_PROGRESS", message }).catch(() => {});
}

// --- Main Orchestrator: EUXP 완료 후 RACE Admin v2 1탭 HUD + 순수 API 업데이트 ---
async function runRaceV2UpdateApi(data) {
    const rawRaceId = String(data?.targetRaceId || "").trim();
    const newBlockTitle = String(data?.blockTitle || "").trim();
    const curatorTabId = data?._curatorTabId || null;
    if (!rawRaceId) return;

    const startedAt = Date.now();
    let raceTabId = null;
    let heartbeat = null;
    const hud = {
        version: EXT_VERSION,
        status: "running",
        headline: `대상 확인 중: ${rawRaceId}`,
        simulatorTarget: rawRaceId,
        elapsedSec: 0,
        logs: ["✅ EUXP 편성 주입 완료"]
    };

    const pushHud = async (headline, logLine = null) => {
        if (headline) hud.headline = headline;
        if (logLine) hud.logs.push(logLine);
        hud.elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
        await paintRaceHud(raceTabId, hud);
        if (headline) sendProgressToCurator(curatorTabId, headline);
    };

    try {
        // 1) RACE Admin v2 창 1개를 먼저 띄워 진행 현황을 바로 보여주고 MV3 Keep-Alive 유지
        const initType = /\.race$/i.test(rawRaceId) ? "Reference" : "Block";
        const initUrl = /\.(race|block)$/i.test(rawRaceId)
            ? buildRaceV2Url(initType, rawRaceId)
            : `${RACE_V2_ORIGIN}/v2/`;
        const raceTab = await chrome.tabs.create({ url: initUrl, active: true });
        raceTabId = raceTab.id;

        // 2초마다 경과시간 갱신 → 사용자 진행 확인 + Chrome MV3 30초 워커 종료 방지
        heartbeat = setInterval(() => {
            hud.elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
            paintRaceHud(raceTabId, hud);
            chrome.runtime.getPlatformInfo(() => {});
        }, 2000);

        await pushHud("🔄 로그인 세션 및 RACE 구조 조회 중...");
        const session = await getRaceSession();
        const plan = await resolveRacePlan(rawRaceId, session);
        console.log("✅ [RACE API] 실행 계획 수립 완료:", {
            inputType: plan.inputType,
            editBlockId: plan.editBlockId,
            buildTargets: plan.buildTargets
        });

        // 확장자 없는 입력이었으면 확정된 URL로 이동
        hud.simulatorTarget = plan.raceId || plan.editBlockId;
        const finalTargetUrl = buildRaceV2Url(
            plan.raceId ? "Reference" : "Block",
            plan.raceId || plan.editBlockId
        );
        if (initUrl !== finalTargetUrl) {
            await chrome.tabs.update(raceTabId, { url: finalTargetUrl }).catch(() => {});
        }
        await pushHud(
            `대상 확인 완료 (${plan.editBlockId})`,
            `✅ 구조 조회 완료: ${plan.buildTargets.map((t) => t.title).join(" → ")}`
        );

        // 2) 블록 레이블 수정 (PUT /mgmt/blocks/{blockId}/)
        let labelStatus = "변경 생략(빈 타이틀)";
        if (newBlockTitle) {
            if (plan.currentBlockLabel === newBlockTitle) {
                labelStatus = `이미 동일 ('${newBlockTitle}')`;
                await pushHud("블록 레이블 동일 — 바로 빌드 진행", `ℹ️ 블록 레이블 이미 동일: ${newBlockTitle}`);
            } else {
                await pushHud(`✏️ 블록 레이블 변경 중 (${plan.editBlockId})...`);
                await updateRaceBlockLabelApi(plan.editBlockId, plan.primaryBlockEntity, newBlockTitle, session);
                labelStatus = `변경 완료 ('${newBlockTitle}')`;
                await pushHud("블록 레이블 저장 검증 완료", `✅ 블록 레이블 변경 완료: ${newBlockTitle}`);
            }
        }

        // 3) 수유 → 성수 순차 빌드 API 직접 호출 (Block 완료 후 3초 여유 → Reference 실행)
        const completedBuilds = [];
        let hasAsyncAccepted = false;
        for (let idx = 0; idx < plan.buildTargets.length; idx++) {
            const target = plan.buildTargets[idx];
            const kindKr = target.type === "Reference" ? "레퍼런스" : "블록";
            if (idx > 0 && target.type === "Reference") {
                await pushHud("⏳ 블록 반영 대기 후 레퍼런스 빌드 준비 중 (3초)...");
                await sleep(3000);
            }
            const siteResults = await runRaceBuildTargetApi(target, (siteLabel, phase, resultLabel) => {
                if (phase === "running") {
                    pushHud(`🚀 ${kindKr} [${target.title}] ${siteLabel} 빌드 요청 중...`);
                } else if (phase === "done") {
                    pushHud(null, `✅ ${kindKr} ${target.title} · ${resultLabel}`);
                }
            });
            if (siteResults.some((r) => r.asyncAccepted)) hasAsyncAccepted = true;
            completedBuilds.push(`${kindKr}: ${target.title} [${siteResults.map((r) => r.label).join(" / ")}]`);
        }

        // 4) 완료 HUD 표시 + AI Curator 탭 토스트 동기화
        hud.status = "done";
        hud.headline = "✨ EUXP 주입 및 RACE v2 업데이트 완료!";
        if (hasAsyncAccepted) {
            hud.logs.push("ℹ️ 성수 등 지연 국사는 요청이 정상 접수되어 서버에서 비동기 완료됩니다. (키바나/시뮬레이터 확인)");
        }
        if (plan.isMultiBlock) {
            hud.logs.push(`ℹ️ 다중 블록 레퍼런스: 1번 블록(${plan.editBlockId}) 레이블 변경 + 전체 빌드 요청 완료`);
        }
        hud.elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
        await paintRaceHud(raceTabId, hud);

        const summary = `✅ RACE v2 업데이트 완료 (${plan.editBlockId})`;
        const curatorId = await findCuratorTabId(curatorTabId);
        if (curatorId) {
            chrome.tabs.sendMessage(curatorId, { type: "RACE_V2_RESULT", ok: true, summary, alertText: null }).catch(() => {});
        }
        console.log("✅ [RACE API] 전체 공정 완료:", completedBuilds);
    } catch (error) {
        console.error("❌ [RACE API] 자동화 중단:", error);
        hud.status = "error";
        hud.headline = "❌ RACE v2 업데이트 중단";
        hud.logs.push(`❌ 사유: ${error.message}`);
        hud.logs.push("ℹ️ EUXP 편성 주입은 이미 완료되었습니다. 필요 시 RACE Admin v2 로그인 상태를 확인해 주세요.");
        hud.elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
        await paintRaceHud(raceTabId, hud);

        const curatorId = await findCuratorTabId(curatorTabId);
        if (curatorId) {
            chrome.tabs.sendMessage(curatorId, {
                type: "RACE_V2_RESULT",
                ok: false,
                summary: `❌ RACE v2 오류: ${error.message}`,
                alertText: null
            }).catch(() => {});
        }
    } finally {
        if (heartbeat) clearInterval(heartbeat);
    }
}

// --- Helper: RACE Admin v2 시뮬레이터 자동 진입 + 로그인 + 대상 항목 자동 선택 (통합 마스터 v2 패턴) ---
async function openRaceV2Simulator(tabId, targetTitle) {
    try {
        await chrome.tabs.update(tabId, { active: true });
        const tabBefore = await chrome.tabs.get(tabId);
        const alreadySim = /^http:\/\/1\.255\.152\.46:5630\/v2\/simulator(?:\/login)?\/?$/.test(tabBefore.url || "");

        // 1) 앱 좌측 메뉴의 시뮬레이터 링크(a[href="/v2/simulator/login"]) 클릭 → Vue 라우터/세션 정상 초기화
        if (!alreadySim) {
            let clickedMenu = false;
            try {
                const res = await chrome.scripting.executeScript({
                    target: { tabId },
                    func: async () => {
                        for (let attempt = 0; attempt < 25; attempt++) {
                            const links = [...document.querySelectorAll('a[href="/v2/simulator/login"]')].filter(
                                (el) =>
                                    el.isConnected &&
                                    el.getClientRects().length > 0 &&
                                    getComputedStyle(el).visibility !== "hidden" &&
                                    (el.querySelector(".v-list-item-title")?.textContent || el.textContent).trim() === "시뮬레이터"
                            );
                            if (links.length === 1) {
                                links[0].click();
                                return { clicked: true };
                            }
                            // 좌측 메뉴가 접혀 있으면 햄버거/토글 버튼 탐색 없이 잠시 대기
                            await new Promise((r) => setTimeout(r, 150));
                        }
                        return { clicked: false };
                    }
                });
                clickedMenu = !!res?.[0]?.result?.clicked;
            } catch {
                // 클릭 직후 풀 페이지 이동으로 컨텍스트가 닫힌 경우 정상 진행
                clickedMenu = true;
            }
            if (!clickedMenu) {
                await chrome.tabs.update(tabId, { url: `${RACE_V2_ORIGIN}/v2/simulator/login` });
            }
        }

        // 2) /v2/simulator/login 자동 로그인 버튼 클릭 후 /v2/simulator 도착 대기
        let clickedLogin = false;
        let ready = false;
        for (let attempt = 0; attempt < 120; attempt++) {
            await sleep(250);
            const t = await chrome.tabs.get(tabId);
            if (t.status !== "complete" || !t.url) continue;
            let u;
            try { u = new URL(t.url); } catch { continue; }
            if (u.origin !== RACE_V2_ORIGIN) break;
            if (/^\/v2\/simulator\/?$/.test(u.pathname)) {
                ready = true;
                break;
            }
            if (!/^\/v2\/simulator\/login\/?$/.test(u.pathname) || clickedLogin) continue;
            try {
                const res = await chrome.scripting.executeScript({
                    target: { tabId },
                    func: () => {
                        if (!/^\/v2\/simulator\/login\/?$/.test(location.pathname)) return { waiting: true };
                        const visible = (el) =>
                            el.isConnected &&
                            el.getClientRects().length > 0 &&
                            !el.disabled &&
                            !el.closest("#race-unified-panel, #ai-curator-race-hud");
                        let candidates = [...document.querySelectorAll(".btn_login")].filter(visible);
                        if (!candidates.length) {
                            candidates = [...document.querySelectorAll('button, input[type="submit"], a[role="button"]')].filter(
                                (el) => visible(el) && (el.textContent || el.value || "").trim() === "로그인"
                            );
                        }
                        if (candidates.length === 1) {
                            candidates[0].click();
                            return { clicked: true };
                        }
                        return { waiting: true };
                    }
                });
                if (res?.[0]?.result?.clicked) clickedLogin = true;
            } catch {}
        }

        // 3) 시뮬레이터 도착 후 방금 업데이트한 레퍼런스/블록 자동 검색 & 선택
        const cleanTitle = String(targetTitle || "").trim();
        if (ready && cleanTitle && /\.(race|block)$/i.test(cleanTitle)) {
            await chrome.scripting.executeScript({
                target: { tabId },
                args: [cleanTitle],
                func: async (titleStr) => {
                    const norm = (text) => String(text || "").replace(/\s+/g, " ").trim();
                    const visible = (el) =>
                        el &&
                        el.isConnected &&
                        el.getClientRects().length > 0 &&
                        getComputedStyle(el).visibility !== "hidden" &&
                        !el.closest("#race-unified-panel, #ai-curator-race-hud");
                    const wait = (read, timeout = 20000) =>
                        new Promise((resolve) => {
                            const start = performance.now();
                            const tick = () => {
                                try {
                                    const val = read();
                                    if (val) return resolve(val);
                                } catch {}
                                if (performance.now() - start >= timeout) return resolve(null);
                                setTimeout(tick, 200);
                            };
                            tick();
                        });

                    const categoryName = /\.race$/i.test(titleStr) ? "레퍼런스" : "블록";
                    const combo = await wait(() =>
                        [...document.querySelectorAll('input[role="combobox"][aria-label="카테고리 선택"]')].find(visible)
                    );
                    if (!combo) return;
                    const control = combo.closest(".v-field");
                    if (!control) return;
                    const categoryValue = () => norm(control.querySelector(".v-select__selection-text")?.textContent || combo.value);
                    const menuContent = () => {
                        const ids = [...new Set([combo, control]
                            .flatMap((el) => [el.getAttribute("aria-controls"), el.getAttribute("aria-owns")])
                            .filter(Boolean)
                            .flatMap((v) => v.split(/\s+/)))];
                        return ids
                            .map((id) => document.getElementById(id))
                            .filter(Boolean)
                            .map((root) => root.querySelector(".v-overlay__content") || root)
                            .find(visible) || null;
                    };

                    if (categoryValue() !== categoryName) {
                        if (!menuContent()) {
                            combo.focus();
                            combo.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1 }));
                            combo.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
                            combo.click();
                        }
                        const menu = await wait(menuContent, 8000);
                        if (menu) {
                            const option = await wait(
                                () =>
                                    [...menu.querySelectorAll('[role="option"]')].find(
                                        (el) => visible(el) && norm(el.querySelector(".v-list-item-title")?.textContent) === categoryName
                                    ),
                                8000
                            );
                            if (option) option.click();
                            await wait(() => categoryValue() === categoryName, 5000);
                        }
                    }
                    if (menuContent()) {
                        combo.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", code: "Tab", bubbles: true }));
                    }

                    const search = await wait(() =>
                        [...document.querySelectorAll('input[aria-label="항목 검색"][placeholder="검색"]')].find(
                            (el) => visible(el) && !el.disabled && !el.readOnly && !el.closest(".v-overlay--active")
                        )
                    );
                    if (!search) return;
                    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(search, titleStr);
                    search.dispatchEvent(new Event("input", { bubbles: true }));
                    search.dispatchEvent(new Event("change", { bubbles: true }));

                    const item = await wait(() =>
                        [...document.querySelectorAll('[role="listitem"][aria-label]')].find(
                            (el) => visible(el) && el.getAttribute("aria-label") === titleStr
                        )
                    );
                    if (item) item.click();
                }
            });
        }
    } catch (err) {
        console.error("❌ [RACE Simulator] 이동 오류:", err);
    }
}

// --- Helper: 확장 버전 + RACE/EUXP 로그인 현황 실시간 진단 ---
async function checkSystemStatus() {
    // 1) RACE Admin v2 로그인 세션 확인 (session 쿠키)
    let race = { loggedIn: false, user: "", detail: "로그인 필요" };
    try {
        const s = await getRaceSession();
        race = { loggedIn: true, user: s.email, detail: s.email };
    } catch {
        race = { loggedIn: false, user: "", detail: "로그인 필요" };
    }

    // 2) EUXP 로그인 세션 확인 (쿠키 + libMen.do 경량 GET)
    let euxp = { loggedIn: false, state: "logged_out", detail: "로그인 필요" };
    try {
        const cookies = await chrome.cookies.getAll({ url: "https://euxp.skbroadband.com:8443/" });
        const hasSessionCookie = cookies.some((c) => /JSESSIONID|SESSION|SSO|TOKEN/i.test(c.name) && c.value);
        if (!hasSessionCookie && cookies.length === 0) {
            euxp = { loggedIn: false, state: "logged_out", detail: "미로그인" };
        } else {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 3500);
            try {
                const res = await fetch("https://euxp.skbroadband.com:8443/menu/libmen/libMen.do", {
                    method: "GET",
                    credentials: "include",
                    cache: "no-store",
                    redirect: "manual",
                    signal: ctrl.signal
                });
                if (
                    res.type === "opaqueredirect" ||
                    (res.status >= 300 && res.status < 400) ||
                    res.status === 401 ||
                    res.status === 403
                ) {
                    euxp = { loggedIn: false, state: "logged_out", detail: "로그인 만료" };
                } else if (res.ok) {
                    const html = await res.text();
                    const looksLogin =
                        /login\.do|비밀번호|로그인\s*하십시오|ssoLogin/i.test(html) &&
                        !/menuBasId|librarySearchBtn/i.test(html);
                    euxp = looksLogin
                        ? { loggedIn: false, state: "logged_out", detail: "로그인 필요" }
                        : { loggedIn: true, state: "logged_in", detail: "연결됨" };
                } else {
                    euxp = { loggedIn: false, state: "unknown", detail: `HTTP ${res.status}` };
                }
            } catch (e) {
                euxp = {
                    loggedIn: false,
                    state: "unreachable",
                    detail: e.name === "AbortError" ? "응답 지연" : "사내망 확인"
                };
            } finally {
                clearTimeout(timer);
            }
        }
    } catch {
        euxp = { loggedIn: false, state: "unknown", detail: "확인 불가" };
    }

    return {
        ok: true,
        extVersion: EXT_VERSION,
        race,
        euxp,
        checkedAt: Date.now()
    };
}

// --- Message Router ---
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    // -1. AI Curator 웹 연동 현황 조회 (확장 버전 + EUXP/RACE 로그인 상태)
    if (request.type === "GET_SYSTEM_STATUS") {
        checkSystemStatus()
            .then((status) => sendResponse(status))
            .catch((err) => sendResponse({ ok: false, extVersion: EXT_VERSION, error: err?.message || "check_failed" }));
        return true;
    }

    // 0. RACE HUD에서 시뮬레이터 열기 요청
    if (request.type === "OPEN_RACE_SIMULATOR" && sender?.tab?.id) {
        openRaceV2Simulator(sender.tab.id, request.targetTitle || "");
        return;
    }

    // 1. EUXP 탭 열고 주입 (요청을 보낸 AI Curator 탭 ID 보존)
    if (request.type === "OPEN_EUXP_AND_UPLOAD") {
        const euxpUrl = "https://euxp.skbroadband.com:8443/menu/libmen/libMen.do";
        const curatorTabId = sender?.tab?.id || null;
        const payload = {
            ...(request.data?.data || {}),
            _curatorTabId: curatorTabId
        };
        chrome.tabs.create({ url: euxpUrl }, (tab) => {
            if (chrome.runtime.lastError || !tab) {
                console.error("❌ [EUXP] 탭 생성 실패:", chrome.runtime.lastError?.message);
                sendResponse({ ok: false, error: chrome.runtime.lastError?.message || "tab_create_failed" });
                return;
            }
            sendResponse({ ok: true, version: EXT_VERSION, tabId: tab.id });
            setTimeout(() => {
                chrome.tabs.sendMessage(tab.id, {
                    type: "EXECUTE_EUXP_AUTOMATION",
                    data: payload
                });
            }, 4000);
        });
        return true;
    }

    // 2. EUXP 완료 -> RACE Admin v2 1탭 HUD + 순수 API 업데이트 실행
    if (request.type === "EUXP_COMPLETED") {
        const data = request.data;

        // 주입 완료된 EUXP 탭 닫기
        if (sender.tab && sender.tab.id) {
            chrome.tabs.remove(sender.tab.id).catch(() => {});
        }

        if (data?.targetRaceId && String(data.targetRaceId).trim() !== "") {
            runRaceV2UpdateApi(data);
        } else {
            findCuratorTabId(data?._curatorTabId || null).then((tabId) => {
                if (!tabId) return;
                chrome.tabs.sendMessage(tabId, {
                    type: "RACE_V2_RESULT",
                    ok: true,
                    summary: "✅ EUXP 편성 주입 완료 (RACE 미연동)",
                    alertText: "✨ [AI Curator] EUXP 라이브러리 편성 주입이 완료되었습니다! (RACE 미연동 프리셋)"
                }).catch(() => {});
            });
        }
    }
});
