// background.js (v5.0 - RACE Admin v2 100% Pure REST API)

const EXT_VERSION = "5.0.1";
const RACE_V2_ORIGIN = "http://1.255.152.46:5630";
const BUILD_TIMEOUT_MS = 90000; // RACE 성수/수유 동기 빌드 응답 대기(90초 — 웹 UI 기본 10초 타임아웃 해소)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Helper: RACE Admin v2 session 쿠키에서 Race-Bearer 토큰 & 로그인 ID(email) 추출 ---
async function getRaceSession() {
    if (!chrome.cookies || !chrome.cookies.get) {
        throw new Error("확장 프로그램에 cookies 권한이 없습니다. 최신 버전(v5.0)으로 다시 로드해 주세요.");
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
//  - .block 입력: 해당 블록만 레이블 편집 + 성수/수유 빌드 (상위 레퍼런스 자동 빌드 안 함)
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
// RACE Admin v2 프론트엔드 getPayload() 스펙과 100% 동일하게 기존 24개 필드를 보존하고 blockLabel만 교체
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

        // 수정 직후 GET으로 실제 서버 반영 검증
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

// --- API 2: 성수 / 수유 빌드 직접 호출 (POST /mgmt_{ssu|suy}/build/{blocks|references}/{title}/) ---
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

        let data = null;
        try {
            data = await response.json();
        } catch {
            // JSON이 아닌 응답이어도 HTTP 상태 확인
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
            warning: null,
            label: `${siteLabel}(✓${batchTime ? ` ${batchTime}` : ""})`
        };
    } catch (error) {
        if (error.name === "AbortError") {
            // 요청은 이미 전송되었으므로 중복 방지를 위해 재요청하지 않고 경고로 기록
            return {
                ok: true,
                warning: `응답 지연(${Math.round(BUILD_TIMEOUT_MS / 1000)}초 초과)`,
                label: `${siteLabel}(⚠️ 응답 지연)`
            };
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

// 대상 1건에 대해 성수(mgmt_ssu) → 1.5초 대기 → 수유(mgmt_suy) 순차 호출
// 이유: 성수/수유가 Spring Batch JobRepository를 공유하고 start=YYYYMMDDHHMMSS(초 단위)를 키로 사용하므로
//       동시(같은 초) 호출 시 "A job instance already exists" 충돌이 발생함
async function runRaceBuildTargetApi(item) {
    const results = [];
    const sites = [
        ["ssu", "성수"],
        ["suy", "수유"]
    ];
    for (let i = 0; i < sites.length; i++) {
        const [siteKey, siteLabel] = sites[i];
        if (i > 0) await sleep(1500); // 반드시 다른 초(YYYYMMDDHHMMSS)에 시작되도록 보장
        console.log(`▶ [RACE API] ${item.type} (${item.title}) - ${siteLabel} 빌드 호출`);
        let res;
        try {
            res = await triggerRaceBuildApi(item, siteKey, siteLabel);
        } catch (err) {
            // 혹시 타 작업자와 같은 초에 겹쳐 미실행 거절된 경우에만 2초 후 1회 재시도
            if (err?.isDuplicateSecond) {
                console.warn(`⚠️ [RACE API] ${item.title} / ${siteLabel} 초 단위 키 충돌 감지 → 2초 후 1회 재시도`);
                await sleep(2000);
                res = await triggerRaceBuildApi(item, siteKey, siteLabel);
            } else {
                throw err;
            }
        }
        console.log(`✅ [RACE API] ${item.type} (${item.title}) - ${res.label}`);
        results.push(res);
    }
    return results;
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

async function sendFinalResult(curatorTabId, ok, summary, alertText) {
    const tabId = await findCuratorTabId(curatorTabId);
    if (tabId) {
        try {
            await chrome.tabs.sendMessage(tabId, {
                type: "RACE_V2_RESULT",
                ok,
                summary,
                alertText
            });
            return;
        } catch {}
        try {
            await chrome.scripting.executeScript({
                target: { tabId },
                args: [alertText],
                func: (msg) => alert(msg)
            });
            return;
        } catch {}
    }
    // AI Curator 탭이 닫혀 있을 때만 폴백으로 RACE v2 탭에 알림 표시
    try {
        const fallbackTab = await chrome.tabs.create({ url: `${RACE_V2_ORIGIN}/v2/`, active: true });
        setTimeout(() => {
            chrome.scripting.executeScript({
                target: { tabId: fallbackTab.id },
                args: [alertText],
                func: (msg) => alert(msg)
            }).catch(() => {});
        }, 2000);
    } catch (e) {
        console.error("[AI Curator] 최종 알림 표시 실패:", e, alertText);
    }
}

// --- Main Orchestrator: EUXP 완료 후 RACE Admin v2 순수 API 업데이트 (탭 미오픈) ---
async function runRaceV2UpdateApi(data) {
    const rawRaceId = String(data?.targetRaceId || "").trim();
    const newBlockTitle = String(data?.blockTitle || "").trim();
    const curatorTabId = data?._curatorTabId || null;
    if (!rawRaceId) return;

    try {
        // [STEP 1] session 쿠키에서 인증 토큰 추출 및 실행 계획 수립
        await sendProgressToCurator(curatorTabId, "🔄 [RACE API] 로그인 세션 및 구조 확인 중...");
        const session = await getRaceSession();
        const plan = await resolveRacePlan(rawRaceId, session);
        console.log("✅ [RACE API] 실행 계획 수립 완료:", {
            inputType: plan.inputType,
            editBlockId: plan.editBlockId,
            buildTargets: plan.buildTargets
        });

        // [STEP 2] 블록 레이블 수정 (PUT /mgmt/blocks/{blockId}/)
        let labelStatus = "변경 생략(빈 타이틀)";
        if (newBlockTitle) {
            if (plan.currentBlockLabel === newBlockTitle) {
                console.log(`ℹ️ [RACE API] 블록 레이블 이미 동일: ${newBlockTitle}`);
                labelStatus = `이미 동일 ('${newBlockTitle}')`;
            } else {
                await sendProgressToCurator(curatorTabId, `✏️ [RACE API] 블록 레이블 변경 중 (${plan.editBlockId})...`);
                await updateRaceBlockLabelApi(plan.editBlockId, plan.primaryBlockEntity, newBlockTitle, session);
                console.log(`✅ [RACE API] 블록 레이블 변경 & 검증 완료: ${plan.editBlockId}`);
                labelStatus = `변경 완료 ('${newBlockTitle}')`;
            }
        }

        // [STEP 3] 성수/수유 빌드 API 직접 호출 (Block(들) 완료 후 Reference 실행)
        const completedBuilds = [];
        let hasWarning = false;
        for (const target of plan.buildTargets) {
            const kindKr = target.type === "Reference" ? "레퍼런스" : "블록";
            await sendProgressToCurator(curatorTabId, `🚀 [RACE API] ${kindKr} 빌드 실행 중: ${target.title} (성수·수유)...`);
            const siteResults = await runRaceBuildTargetApi(target);
            if (siteResults.some((r) => r.warning)) hasWarning = true;
            completedBuilds.push(`${kindKr}: ${target.title} [${siteResults.map((r) => r.label).join(" / ")}]`);
        }

        // [STEP 4] 완료 알림 (RACE 탭을 열지 않고 AI Curator 탭에 즉시 보고)
        const multiNote = plan.isMultiBlock
            ? `\n※ 다중 블록 레퍼런스입니다. 1번 블록(${plan.editBlockId})의 레이블만 변경했고, 연결된 블록 ${plan.blockIds.length}개와 레퍼런스를 모두 빌드했습니다.`
            : "";
        const warnNote = hasWarning
            ? `\n⚠️ 일부 국사에서 응답 지연 또는 주의 상태가 감지되었습니다. 시뮬레이터(/v2/simulator) 또는 키바나에서 확인해 주세요.`
            : "";
        const alertText =
            `✨ [AI Curator] EUXP 주입 및 RACE v2 API 업데이트 완료!\n\n` +
            `- 처리 방식: RACE v2 REST API 직접 호출 (v${EXT_VERSION})\n` +
            `- 블록 레이블(${plan.editBlockId}): ${labelStatus}\n` +
            `- 성수/수유 빌드 결과 (${completedBuilds.length}건):\n  · ${completedBuilds.join("\n  · ")}` +
            `${warnNote}${multiNote}`;

        await sendFinalResult(curatorTabId, true, `✅ RACE v2 API 업데이트 완료 (${plan.editBlockId})`, alertText);
    } catch (error) {
        console.error("❌ [RACE API] 자동화 중단:", error);
        const alertText =
            `❌ [AI Curator] RACE v2 API 업데이트가 중단되었습니다.\n\n` +
            `사유: ${error.message}\n\n` +
            `(EUXP 편성 주입은 이미 완료되었습니다. 필요 시 RACE Admin v2 로그인 상태를 확인해 주세요.)`;
        await sendFinalResult(curatorTabId, false, `❌ RACE v2 API 오류: ${error.message}`, alertText);
    }
}

// --- Message Router ---
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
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

    // 2. EUXP 완료 -> RACE Admin v2 순수 API 업데이트 실행
    if (request.type === "EUXP_COMPLETED") {
        const data = request.data;

        // 주입 완료된 EUXP 탭 닫기
        if (sender.tab && sender.tab.id) {
            chrome.tabs.remove(sender.tab.id).catch(() => {});
        }

        if (data?.targetRaceId && String(data.targetRaceId).trim() !== "") {
            runRaceV2UpdateApi(data);
        } else {
            // RACE 미연동(EUXP만) 케이스도 AI Curator 탭에 완료 알림
            sendFinalResult(
                data?._curatorTabId || null,
                true,
                "✅ EUXP 편성 주입 완료 (RACE 미연동)",
                "✨ [AI Curator] EUXP 라이브러리 편성 주입이 완료되었습니다! (RACE 미연동 프리셋)"
            );
        }
    }
});
