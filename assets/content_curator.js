// content_curator.js (v5.2)
console.log("🟢 [AI Curator] 익스텐션 감지 스크립트 로드됨 (v5.2 - RACE Pure API + Live Status)");
try {
    document.documentElement.dataset.euxpExtVersion = "5.2";
} catch (e) {}

// 웹페이지(React) / HUD -> 백그라운드 메시지 브리지
window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data) return;

    // 0) AI Curator 웹의 연동 현황(확장 버전·EUXP·RACE 로그인) 실시간 조회
    if (event.data.type === "CHECK_EXT_STATUS") {
        try {
            if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
                window.postMessage({ type: "EXT_STATUS_RESULT", ok: false, stale: true }, "*");
                return;
            }
            chrome.runtime.sendMessage({ type: "GET_SYSTEM_STATUS" }, (res) => {
                if (chrome.runtime.lastError || !res) {
                    window.postMessage(
                        { type: "EXT_STATUS_RESULT", ok: false, stale: true, error: chrome.runtime.lastError?.message || "" },
                        "*"
                    );
                    return;
                }
                window.postMessage({ type: "EXT_STATUS_RESULT", ...res }, "*");
            });
        } catch (err) {
            window.postMessage({ type: "EXT_STATUS_RESULT", ok: false, stale: true, error: err?.message || "" }, "*");
        }
        return;
    }

    // 1) RACE HUD의 '시뮬레이터에서 확인' 버튼 클릭 전달
    if (event.data.type === "OPEN_RACE_SIMULATOR") {
        try {
            if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
                chrome.runtime.sendMessage({
                    type: "OPEN_RACE_SIMULATOR",
                    targetTitle: event.data.targetTitle || ""
                });
            }
        } catch (err) {
            console.error("❌ [AI Curator] 시뮬레이터 이동 요청 실패:", err);
        }
        return;
    }

    if (event.data.type !== "SEND_TO_EUXP") return;

    console.log("🟢 [AI Curator] 엑셀 데이터 수신, 백그라운드로 전달합니다.");

    const notifyReload = () => {
        alert(
            "확장 프로그램이 업데이트되었거나 연결이 끊어졌습니다.\n" +
            "키보드 F5를 눌러 현재 AI Curator 창을 새로고침한 뒤 다시 시도해 주세요!"
        );
    };

    try {
        if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
            notifyReload();
            return;
        }
        chrome.runtime.sendMessage(
            {
                type: "OPEN_EUXP_AND_UPLOAD",
                data: event.data
            },
            (res) => {
                if (chrome.runtime.lastError) {
                    console.error("❌ [AI Curator] 백그라운드 전달 실패:", chrome.runtime.lastError.message);
                    window.postMessage(
                        { type: "EUXP_EXTENSION_ACK", ok: false, error: chrome.runtime.lastError.message },
                        "*"
                    );
                    notifyReload();
                    return;
                }
                window.postMessage(
                    { type: "EUXP_EXTENSION_ACK", ok: true, version: res?.version || "5.1" },
                    "*"
                );
            }
        );
    } catch (err) {
        console.error("❌ [AI Curator] 확장 컨텍스트 무효화:", err);
        window.postMessage({ type: "EUXP_EXTENSION_ACK", ok: false, error: err?.message || "context_invalidated" }, "*");
        notifyReload();
    }
});

// 백그라운드 -> 웹페이지(RACE API 진행 상황 및 최종 완료 토스트)
if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
        if (!msg) return;
        if (msg.type === "RACE_V2_PROGRESS") {
            window.postMessage({ type: "RACE_V2_PROGRESS", message: msg.message }, "*");
        } else if (msg.type === "RACE_V2_RESULT") {
            window.postMessage({ type: "RACE_V2_RESULT", ok: msg.ok, summary: msg.summary }, "*");
            if (msg.alertText) {
                alert(msg.alertText);
            }
        }
    });
}
