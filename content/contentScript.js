/* YouTube History Quick Delete - Content Script */

(function() {
  'use strict';

  // 설정
  const CONFIG = {
    DELETE_LABELS: [
      '시청 기록에서 삭제',
      'Remove from watch history',
      'Remove from Watch history',
      'Remove from watch History'
    ],
    RETRY_DELAYS: [100, 200, 500, 1000], // 지수 백오프
    MAX_RETRIES: 4,
    // Shorts 개별 기록 삭제 지원 여부
    // YouTube가 Shorts 메뉴에도 '시청 기록에서 삭제'를 제공하므로 활성화
    // (Shorts 셸프 아이템 + 일반 행으로 표시되는 Shorts 모두 대상)
    SHORTS_DELETE_ENABLED: true
  };

  // SPA 라우팅 관리
  let overlayRoots = new Set();       // 붙인 오버레이 루트 노드들 추적
  let mo;                             // MutationObserver
  let initialized = false;
  let deletedItems = new WeakSet();   // 삭제된 아이템 추적
  let isHistoryPageCache = false;     // 페이지 상태 캐시
  let scanScheduled = false;          // 스캔 예약 상태
  let lastScanTime = 0;               // 마지막 스캔 시간

  // 시청기록 페이지인지 확인 (캐시 사용)
  function isHistoryPage() {
    const currentPath = location.pathname;
    const isHistory = currentPath.startsWith('/feed/history');
    isHistoryPageCache = isHistory;
    return isHistory;
  }

  // 유틸리티 함수들
  const utils = {
    waitFor: (condition, timeout = 3000) => {
      return new Promise((resolve, reject) => {
        const startTime = Date.now();
        const check = () => {
          if (condition()) {
            resolve();
          } else if (Date.now() - startTime > timeout) {
            reject(new Error('Timeout'));
          } else {
            setTimeout(check, 50);
          }
        };
        check();
      });
    },

    sleep: (ms) => new Promise(resolve => setTimeout(resolve, ms)),

    findElement: (selector, parent = document) => {
      return parent.querySelector(selector);
    },

    findElements: (selector, parent = document) => {
      return Array.from(parent.querySelectorAll(selector));
    },

    createElement: (tag, className, innerHTML) => {
      const el = document.createElement(tag);
      if (className) el.className = className;
      if (innerHTML) el.innerHTML = innerHTML;
      return el;
    }
  };

  // 삭제 오버레이 생성
  function createDeleteOverlay() {
    const overlay = utils.createElement('button', 'dh-delete-overlay');
    overlay.setAttribute('aria-label', 'Delete from watch history');
    overlay.innerHTML = `
      <svg viewBox="0 0 24 24">
        <path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/>
      </svg>
    `;
    return overlay;
  }

  // 썸네일 컨테이너 찾기
  function findThumbnailContainer(item) {
    
    // 쇼츠와 일반 동영상을 구분해서 처리
    const isShorts = item.tagName.toLowerCase().includes('shorts') || 
                     item.className.includes('shorts') ||
                     item.querySelector('a[href*="/shorts"]') ||
                     item.querySelector('[href*="/shorts"]');
    
    // 실제 HTML 구조에 맞는 셀렉터들 (업데이트됨)
    const selectors = [
      'yt-thumbnail-view-model',  // 새로운 구조
      'ytd-thumbnail',            // 기존 구조
      'a.yt-lockup-view-model__content-image', // 실제 링크 요소
      'a.shortsLockupViewModelHostEndpoint', // Shorts 링크 요소
      'div.shortsLockupViewModelHostThumbnailContainer', // Shorts 썸네일 컨테이너
      'a[href*="/watch"]',        // 비디오 링크
      'a[href*="/shorts"]',       // Shorts 링크
      'a#thumbnail',
      '#thumbnail',
      'img[src*="ytimg.com"]'
    ];
    
    for (const selector of selectors) {
      const thumbnail = utils.findElement(selector, item);
      if (thumbnail) {
        return thumbnail;
      }
    }

    // 부모 요소들도 확인 (최대 3단계까지만)
    let parent = item.parentElement;
    let depth = 0;
    while (parent && depth < 3) {
      for (const selector of selectors) {
        const thumbnail = utils.findElement(selector, parent);
        if (thumbnail) {
          return thumbnail;
        }
      }
      parent = parent.parentElement;
      depth++;
    }

    return null;
  }

  // Shorts 아이템인지 확인
  function isShortsItem(item) {
    const tag = item.tagName.toLowerCase();
    return tag.includes('shorts') ||
           item.className.includes('shorts') ||
           item.querySelector('a[href*="/shorts"]') !== null;
  }

  // 아이템에 삭제 오버레이 추가
  function addDeleteOverlay(item) {

    // 시청기록 페이지가 아니면 오버레이 추가하지 않음
    if (!isHistoryPage()) {
      return;
    }

    // Shorts 개별 삭제가 비활성화된 경우 Shorts 아이템 건너뜀
    if (!CONFIG.SHORTS_DELETE_ENABLED && isShortsItem(item)) {
      return;
    }
    
    // 이미 마운트되었는지 확인하되, 실제 오버레이가 있는지도 확인
    if (item.getAttribute('data-dh-mounted') === '1') {
      const existingOverlay = item.querySelector('.dh-delete-overlay');
      if (existingOverlay) {
        return; // 이미 마운트되고 오버레이도 있음
      }
      // 마운트 표시는 있지만 실제 오버레이가 없으면 다시 처리
      item.removeAttribute('data-dh-mounted');
    }

    const thumbnail = findThumbnailContainer(item);
    if (!thumbnail) {
      return;
    }

    // 썸네일 컨테이너에 이미 오버레이가 있는지 확인 (중복 방지)
    const existingOverlayInThumbnail = thumbnail.querySelector('.dh-delete-overlay');
    if (existingOverlayInThumbnail) {
      // 이미 오버레이가 있으면 마운트 표시만 하고 종료
      item.setAttribute('data-dh-mounted', '1');
      overlayRoots.add(item);
      return;
    }

    // 썸네일 컨테이너에 relative 포지셔닝 보정
    const computedStyle = window.getComputedStyle(thumbnail);
    if (computedStyle.position === 'static') {
      thumbnail.style.position = 'relative';
    }

    const overlay = createDeleteOverlay();
    
    overlay.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      deleteHistoryItem(item, overlay);
    });
    
    // 추가적인 이벤트 차단
    overlay.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    });
    
    overlay.addEventListener('mouseup', (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    });

    thumbnail.appendChild(overlay);
    item.setAttribute('data-dh-mounted', '1');
    
    // 오버레이 루트 노드 추적에 추가
    overlayRoots.add(item);
    
  }

  // 화면에 실제로 렌더링된 요소인지 확인
  // (닫힌 메뉴의 항목도 DOM에 숨겨진 채 남아 있으므로 걸러내야 함)
  function isRendered(el) {
    return el.getClientRects().length > 0;
  }

  // 메뉴 버튼 찾기 (개선된 버전)
  function findMenuButton(item) {
    // 확장이 추가한 삭제 오버레이 버튼은 메뉴 버튼 후보에서 제외
    const findButton = (root, selector) =>
      Array.from(root.querySelectorAll(selector))
        .find(el => !el.closest('.dh-delete-overlay')) || null;
    
    const selectors = [
      // 실제 구조 기반 셀렉터들 (Shorts와 일반 영상 모두)
      'button[aria-label="추가 작업"]',
      'button[aria-label="작업 메뉴"]',
      'button[title="추가 작업"]',
      'button[title="작업 메뉴"]',
      '.yt-spec-button-shape-next--icon-button',
      'button.yt-spec-button-shape-next',
      
      // 새로운 구조 셀렉터들
      'button-view-model button',
      'yt-spec-button-shape-next',
      'button[aria-haspopup="menu"]',
      
      // ytd-menu-renderer 내부 버튼들
      'ytd-menu-renderer button[aria-haspopup="menu"]',
      'ytd-menu-renderer #button',
      'ytd-menu-renderer yt-icon-button',
      'ytd-menu-renderer button',
      
      // 일반적인 메뉴 버튼 패턴들
      'button[aria-label*="추가"]',
      'button[aria-label*="메뉴"]',
      'button[aria-label*="옵션"]',
      'button[aria-label*="작업"]',
      'button[title*="추가"]',
      'button[title*="메뉴"]',
      'button[title*="옵션"]',
      'button[title*="작업"]',
      
      // 아이템 내부의 모든 버튼 (백업용)
      'button',
      'yt-icon-button'
    ];

    for (const selector of selectors) {
      const button = findButton(item, selector);
      if (button) {
        return button;
      }
    }
    
    // 부모 요소들도 확인
    let parent = item.parentElement;
    let depth = 0;
    while (parent && depth < 3) {
      for (const selector of selectors) {
        const button = findButton(parent, selector);
        if (button) {
          return button;
        }
      }
      parent = parent.parentElement;
      depth++;
    }
    
    return null;
  }

  // 메뉴 항목 안의 실제 클릭 대상 찾기
  // 새 시트 메뉴는 yt-list-item-view-model(role="presentation") 안에
  // button[role="menuitem"]이 있으므로 내부 요소를 클릭해야 함
  // (내부 요소 클릭은 상위로 버블링되므로 기존 구조에서도 동작)
  function resolveMenuClickTarget(item) {
    const inner = Array.from(item.querySelectorAll('[role="menuitem"], button'))
      .find(isRendered);
    return inner || item;
  }

  // 화면에 보이는 '시청 기록에서 삭제' 항목인지 확인
  function isVisibleDeleteMenuItem(item) {
    if (!isRendered(item)) return false;
    const text = item.textContent.trim();
    return CONFIG.DELETE_LABELS.some(label => text.includes(label));
  }

  // 메뉴 항목 찾기 (개선된 버전)
  async function findDeleteMenuItemSimple() {
    
    // 더 포괄적인 셀렉터들
    const simpleSelectors = [
      'ytd-menu-service-item-renderer',
      'yt-list-item-view-model',
      '[role="menuitem"]',
      'button[role="menuitem"]',
      'a[role="menuitem"]',
      'div.yt-list-item-view-model__container',
      'div.yt-list-item-view-model__label'
    ];
    
    // 먼저 메뉴 컨테이너 내부에서 찾기
    const menuContainers = [
      'ytd-popup-container',
      'tp-yt-iron-dropdown',
      'yt-sheet-view-model',
      'yt-contextual-sheet-layout',
      'yt-list-view-model'
    ];
    
    // 닫힌 메뉴(display: none)의 잔여 항목은 건너뛰고 현재 열린 메뉴만 대상으로 함
    for (const containerSelector of menuContainers) {
      const containers = document.querySelectorAll(containerSelector);

      for (const container of containers) {
        for (const selector of simpleSelectors) {
          const items = container.querySelectorAll(selector);

          for (const item of items) {
            if (isVisibleDeleteMenuItem(item)) {
              return resolveMenuClickTarget(item);
            }
          }
        }
      }
    }
    
    // 메뉴 컨테이너에서 찾지 못했으면 전체 문서에서 찾기
    for (const selector of simpleSelectors) {
      const items = document.querySelectorAll(selector);
      
      for (const item of items) {
        if (isVisibleDeleteMenuItem(item)) {
          return resolveMenuClickTarget(item);
        }
      }
    }
    
    return null;
  }

  // 메뉴 항목 찾기 (기존 복잡한 버전 - 백업용)
  async function findDeleteMenuItem() {
    // 메뉴가 열렸는지 확인 (실제 구조 기반)
    const menuSelectors = [
      'ytd-popup-container', // 실제 메뉴 컨테이너
      'tp-yt-iron-dropdown', // 드롭다운 컨테이너
      'yt-sheet-view-model', // 시트 뷰 모델
      'yt-contextual-sheet-layout', // 컨텍스트 시트 레이아웃
      'ytd-menu-popup-renderer',
      'ytd-menu-renderer'
    ];
    
    let menu = null;
    for (const selector of menuSelectors) {
      menu = utils.findElement(selector);
      if (menu && menu.style.display !== 'none' && menu.offsetHeight > 0) {
        break;
      }
    }
    
    if (!menu) {
      return null;
    }

    // 메뉴 항목들이 로드될 때까지 대기
    let attempts = 0;
    const maxAttempts = 15;
    
    while (attempts < maxAttempts) {
      await utils.sleep(200);
      attempts++;
      
      // 메뉴 내부뿐만 아니라 전체 문서에서 메뉴 항목들을 찾기
      const hasMenuItems = menu.querySelector('[role="menuitem"]') || 
                          menu.querySelector('yt-list-item-view-model') ||
                          menu.querySelector('yt-list-view-model') ||
                          document.querySelector('yt-list-item-view-model[role="menuitem"]') ||
                          document.querySelector('yt-list-item-view-model') ||
                          menu.textContent.includes('시청 기록에서 삭제') ||
                          menu.textContent.includes('Remove from watch history') ||
                          document.body.textContent.includes('시청 기록에서 삭제') ||
                          document.body.textContent.includes('Remove from watch history') ||
                          menu.textContent.trim().length > 50; // 메뉴 버튼만 있는 경우보다 긴 텍스트
      
      if (hasMenuItems) {
        break;
      }
    }

    // 메뉴 항목들 찾기 (실제 구조 기반)
    const itemSelectors = [
      // 새로운 메뉴 구조 (ytd-menu-popup-renderer 기반)
      'ytd-menu-service-item-renderer[role="menuitem"]',
      'ytd-menu-service-item-renderer',
      'tp-yt-paper-item[role="option"]',
      'tp-yt-paper-item',
      
      // 기존 구조 (yt-sheet-view-model 기반)
      'yt-list-item-view-model[role="menuitem"]',
      'yt-list-item-view-model',
      'span[role="text"]', // 사용자가 제공한 HTML 구조에 맞춤
      '.yt-list-item-view-model__title',
      'span.yt-list-item-view-model__title',
      
      // 기존 셀렉터들 (백업용)
      'ytd-menu-popup-renderer ytd-menu-service-item-renderer',
      '[role="menuitem"]',
      'yt-menu-service-item-renderer',
      'button[role="menuitem"]',
      'a[role="menuitem"]'
    ];

    // 먼저 메뉴 내부에서 찾기
    for (const selector of itemSelectors) {
      const items = utils.findElements(selector, menu);
      
      for (const item of items) {
        const text = item.textContent.trim();
        
        if (CONFIG.DELETE_LABELS.some(label => text.includes(label))) {
          // 새로운 메뉴 구조 (ytd-menu-service-item-renderer) 처리
          if (item.tagName.toLowerCase() === 'ytd-menu-service-item-renderer') {
            return item;
          }
          
          // tp-yt-paper-item인 경우 부모 요소 찾기
          if (item.tagName.toLowerCase() === 'tp-yt-paper-item') {
            let parent = item.parentElement;
            let depth = 0;
            while (parent && depth < 5) {
              if (parent.tagName.toLowerCase() === 'ytd-menu-service-item-renderer' ||
                  parent.getAttribute('role') === 'menuitem') {
                return parent;
              }
              parent = parent.parentElement;
              depth++;
            }
            return item;
          }
          
          // 기존 구조 (yt-list-item-view-model) 처리
          if (item.tagName.toLowerCase() === 'yt-list-item-view-model') {
            return item;
          }
          
          // span[role="text"]인 경우 부모 요소 찾기
          if (item.tagName.toLowerCase() === 'span' && item.getAttribute('role') === 'text') {
            let parent = item.parentElement;
            let depth = 0;
            while (parent && depth < 5) {
              if (parent.tagName.toLowerCase() === 'yt-list-item-view-model' ||
                  parent.tagName.toLowerCase() === 'ytd-menu-service-item-renderer' ||
                  parent.getAttribute('role') === 'menuitem' ||
                  parent.tagName === 'BUTTON' || 
                  parent.tagName === 'A' ||
                  parent.onclick ||
                  parent.style.cursor === 'pointer') {
                return parent;
              }
              parent = parent.parentElement;
              depth++;
            }
            // 부모를 찾지 못했으면 span 자체 반환
            return item;
          }
          
          // 클릭 가능한 부모 요소 찾기
          let clickableParent = item;
          let depth = 0;
          while (clickableParent && depth < 5) {
            if (clickableParent.tagName.toLowerCase() === 'yt-list-item-view-model' ||
                clickableParent.getAttribute('role') === 'menuitem' ||
                clickableParent.tagName === 'BUTTON' || 
                clickableParent.tagName === 'A' ||
                clickableParent.onclick ||
                clickableParent.style.cursor === 'pointer' ||
                clickableParent.classList.contains('yt-spec-button-shape-next') ||
                clickableParent.classList.contains('ytd-menu-service-item-renderer')) {
              return clickableParent;
            }
            clickableParent = clickableParent.parentElement;
            depth++;
          }
          
          // 부모를 찾지 못했으면 텍스트 요소 자체를 반환
          return item;
        }
      }
    }
    
    // 메뉴 내부에서 찾지 못했으면 전체 문서에서 찾기
    for (const selector of itemSelectors) {
      const items = utils.findElements(selector, document);
      
      for (const item of items) {
        const text = item.textContent.trim();
        
        if (CONFIG.DELETE_LABELS.some(label => text.includes(label))) {
          // yt-list-item-view-model이면 바로 반환 (실제 구조 기반)
          if (item.tagName.toLowerCase() === 'yt-list-item-view-model') {
            return item;
          }
          
          // span[role="text"]인 경우 부모 요소 찾기
          if (item.tagName.toLowerCase() === 'span' && item.getAttribute('role') === 'text') {
            let parent = item.parentElement;
            let depth = 0;
            while (parent && depth < 5) {
              if (parent.tagName.toLowerCase() === 'yt-list-item-view-model' ||
                  parent.getAttribute('role') === 'menuitem' ||
                  parent.tagName === 'BUTTON' || 
                  parent.tagName === 'A' ||
                  parent.onclick ||
                  parent.style.cursor === 'pointer') {
                return parent;
              }
              parent = parent.parentElement;
              depth++;
            }
            // 부모를 찾지 못했으면 span 자체 반환
            return item;
          }
          
          // 클릭 가능한 부모 요소 찾기
          let clickableParent = item;
          let depth = 0;
          while (clickableParent && depth < 5) {
            if (clickableParent.tagName.toLowerCase() === 'yt-list-item-view-model' ||
                clickableParent.getAttribute('role') === 'menuitem' ||
                clickableParent.tagName === 'BUTTON' || 
                clickableParent.tagName === 'A' ||
                clickableParent.onclick ||
                clickableParent.style.cursor === 'pointer' ||
                clickableParent.classList.contains('yt-spec-button-shape-next') ||
                clickableParent.classList.contains('ytd-menu-service-item-renderer')) {
              return clickableParent;
            }
            clickableParent = clickableParent.parentElement;
            depth++;
          }
          
          // 부모를 찾지 못했으면 텍스트 요소 자체를 반환
          return item;
        }
      }
    }
    
    return null;
  }

  // 시청 기록에서 삭제 실행 (개선된 버전)
  async function deleteHistoryItem(item, overlay) {
    try {
      overlay.classList.add('dh-deleting');

      // 메뉴 버튼 찾기
      const menuButton = findMenuButton(item);
      if (!menuButton) {
        throw new Error('메뉴 버튼을 찾을 수 없음');
      }

      // 메뉴를 열기 전에 이 항목의 메뉴 버튼으로 포커스를 옮김 (스크롤 없이)
      // YouTube 메뉴는 닫힐 때 '열기 직전 포커스 요소'로 포커스를 되돌리는데,
      // 오버레이 클릭은 포커스를 옮기지 않으므로 이전에 삭제한 항목의 안내 문구에
      // 포커스가 남아 있으면 그 위치로 스크롤이 되돌아가는 문제가 생김
      menuButton.focus({ preventScroll: true });
      menuButton.click();

      // 메뉴가 렌더링될 때까지 대기 (최대 2초)
      let deleteItem = null;
      for (let i = 0; i < 10; i++) {
        await utils.sleep(200);
        deleteItem = await findDeleteMenuItemSimple();
        if (deleteItem) {
          break;
        }
      }

      if (!deleteItem) {
        throw new Error('삭제 메뉴 항목을 찾을 수 없음');
      }

      deleteItem.click();

      // 삭제 완료 대기
      await utils.sleep(1000);


      // 삭제된 아이템 추적
      deletedItems.add(item);

      // 오버레이 제거
      overlay.remove();

    } catch (error) {
      overlay.classList.remove('dh-deleting');

      // 실패 시 툴팁 표시
      overlay.title = '삭제 실패: ' + error.message;
      setTimeout(() => {
        overlay.title = 'Delete from watch history';
      }, 3000);
    }
  }

  // 모든 오버레이 제거
  function removeAllOverlays() {

    overlayRoots.forEach(root => {
      const overlays = root.querySelectorAll('.dh-delete-overlay');
      overlays.forEach(overlay => overlay.remove());
      root.removeAttribute('data-dh-mounted');
    });
    overlayRoots.clear();
    deletedItems = new WeakSet(); // 삭제된 아이템 목록 초기화
    initialized = false;

    // 혹시 놓친 오버레이들도 정리
    const allOverlays = document.querySelectorAll('.dh-delete-overlay');
    allOverlays.forEach(overlay => overlay.remove());

    if (mo) {
      mo.disconnect();
      mo = null;
    }

  }

  // 스캔 예약 함수 (throttling 적용)
  function scheduleScan() {
    if (scanScheduled) return;

    const now = Date.now();
    const timeSinceLastScan = now - lastScanTime;
    const minInterval = 1000; // 최소 1초 간격

    if (timeSinceLastScan < minInterval) {
      // 너무 빨리 호출되면 지연 예약
      scanScheduled = true;
      setTimeout(() => {
        scanScheduled = false;
        lastScanTime = Date.now();
        scanHistoryItems();
      }, minInterval - timeSinceLastScan);
    } else {
      // 즉시 실행
      scanScheduled = true;
      requestIdleCallback(() => {
        scanScheduled = false;
        lastScanTime = Date.now();
        scanHistoryItems();
      }, { timeout: 2000 });
    }
  }

  // 오버레이 추가 (중복 안전)
  function addOverlaysIfNeeded() {
    if (!isHistoryPageCache) {
      return;
    }
    // 이미 초기화했다면 중복 주입 방지
    if (initialized) {
      return;
    }
    initialized = true;

    // 초기 스캔 (재시도 로직 포함)
    let retryCount = 0;
    const maxRetries = 5;
    const retryScan = () => {
      const itemCount = scanHistoryItems();

      // 아이템을 찾지 못했고 재시도 횟수가 남았으면 다시 시도
      if (itemCount === 0 && retryCount < maxRetries) {
        retryCount++;
        setTimeout(retryScan, 500);
      }
    };
    retryScan();

    // 동적 로딩 대응 - 최적화된 MutationObserver
    if (!mo) {
      mo = new MutationObserver((mutations) => {
        if (!isHistoryPageCache) {
          return;
        }

        // 실제 비디오 아이템 추가만 감지
        let hasVideoItemAdded = false;
        for (const mutation of mutations) {
          if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
            for (const node of mutation.addedNodes) {
              if (node.nodeType === 1) { // Element 노드만
                const tagName = node.tagName.toLowerCase();
                // 비디오 아이템 관련 태그만 감지
                if (tagName.includes('lockup') ||
                    tagName.includes('renderer') ||
                    tagName.includes('video')) {
                  hasVideoItemAdded = true;
                  break;
                }
              }
            }
            if (hasVideoItemAdded) break;
          }
        }

        if (hasVideoItemAdded) {
          scheduleScan();
        }
      });
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        // 성능 개선: 속성 변경은 무시
        attributes: false,
        characterData: false
      });
    }
  }

  // 라우트 변경 처리
  function onRouteChange() {
    const currentIsHistory = isHistoryPage();

    if (currentIsHistory) {
      addOverlaysIfNeeded();
    } else {
      // 시청기록이 아닌 페이지에선 반드시 정리
      removeAllOverlays();
    }
  }

  // 시청 기록 아이템들 스캔 (성능 최적화)
  function scanHistoryItems() {
    // 실제 HTML 구조에 맞는 셀렉터들 (업데이트됨)
    const selectors = [
      'yt-lockup-view-model',           // 새로운 구조 (실제 HTML에서 확인됨)
      'ytm-shorts-lockup-view-model-v2', // 새로운 Shorts 구조
      'ytm-shorts-lockup-view-model',    // 기존 Shorts 구조
      'ytd-video-renderer',             // 기존 구조
      'ytd-compact-video-renderer',     // 기존 구조
      'ytd-rich-item-renderer',         // 기존 구조
      'ytd-item-section-renderer',      // 섹션 렌더러
      'ytd-grid-video-renderer'         // 그리드 렌더러
    ];

    let totalItems = 0;
    const processedItems = new Set();

    // 배치 처리를 위한 배열
    // 섹션처럼 여러 아이템을 감싸는 컨테이너는 개별 아이템보다 나중에 처리해야
    // 썸네일 중복 오버레이 방지 로직이 개별 아이템에 오버레이를 붙여줌
    const containerSelectors = new Set(['ytd-item-section-renderer']);
    const leafItems = [];
    const containerItems = [];

    for (const selector of selectors) {
      // Shorts 개별 삭제가 비활성화된 경우 Shorts 셀렉터 건너뜀
      if (!CONFIG.SHORTS_DELETE_ENABLED && selector.toLowerCase().includes('shorts')) {
        continue;
      }

      const items = document.querySelectorAll(selector);

      for (const item of items) {
        // 이미 처리된 아이템인지 확인
        if (processedItems.has(item)) continue;

        // 이미 마운트된 아이템 건너뛰기
        if (item.getAttribute('data-dh-mounted') === '1') {
          // 실제로 오버레이가 있는지도 확인
          const existingOverlay = item.querySelector('.dh-delete-overlay');
          if (existingOverlay) {
            processedItems.add(item);
            continue;
          } else {
            // 마운트 표시는 있지만 실제 오버레이가 없으면 다시 처리
            item.removeAttribute('data-dh-mounted');
          }
        }

        // 삭제된 아이템인지 확인
        if (deletedItems.has(item)) {
          continue;
        }

        // 실제로 썸네일이 있는 아이템인지 확인
        const thumbnail = findThumbnailContainer(item);
        if (thumbnail) {
          (containerSelectors.has(selector) ? containerItems : leafItems).push(item);
          processedItems.add(item);
        }
      }
    }

    // 셀렉터 종류 순서가 아니라 문서(화면) 순서대로 처리
    // 일반 영상, 쇼츠 셸프, 쇼츠 행이 섞여 있어도 맨 위 항목부터 버튼이 붙도록 함
    leafItems.sort((a, b) =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1
    );
    const itemsToProcess = [...leafItems, ...containerItems];

    // 배치로 오버레이 추가 (requestIdleCallback 사용)
    if (itemsToProcess.length > 0) {
      const processBatch = (startIndex) => {
        const batchSize = 10; // 한 번에 10개씩 처리
        const endIndex = Math.min(startIndex + batchSize, itemsToProcess.length);

        for (let i = startIndex; i < endIndex; i++) {
          addDeleteOverlay(itemsToProcess[i]);
          totalItems++;
        }

        // 더 처리할 아이템이 있으면 다음 배치 예약
        if (endIndex < itemsToProcess.length) {
          requestIdleCallback(() => processBatch(endIndex), { timeout: 1000 });
        }
      };

      // 첫 배치 시작
      processBatch(0);
    }

    return totalItems; // 처리한 아이템 개수 반환
  }
  
  // 비디오 아이템인지 확인하는 함수
  function isVideoItem(element) {
    // 비디오 관련 클래스나 속성이 있는지 확인
    const className = element.className || '';
    const id = element.id || '';
    const tagName = element.tagName.toLowerCase();
    
    // 비디오 관련 키워드들
    const videoKeywords = [
      'video', 'thumbnail', 'renderer', 'item', 'compact', 'rich', 'grid', 'reel'
    ];
    
    // 태그명이 비디오 관련인지 확인
    if (tagName.includes('video') || tagName.includes('renderer') || tagName.includes('item')) {
      return true;
    }
    
    // 클래스명이 비디오 관련인지 확인
    for (const keyword of videoKeywords) {
      if (className.toLowerCase().includes(keyword)) {
        return true;
      }
    }
    
    // ID가 비디오 관련인지 확인
    for (const keyword of videoKeywords) {
      if (id.toLowerCase().includes(keyword)) {
        return true;
      }
    }
    
    // 자식 요소에 비디오 링크가 있는지 확인
    const videoLinks = element.querySelectorAll('a[href*="/watch"]');
    if (videoLinks.length > 0) {
      return true;
    }
    
    return false;
  }

  // SPA 네비게이션 감지 및 라우팅 처리
  function setupNavigationListener() {

    // 초기 진입 처리
    onRouteChange();

    // YouTube 내부 라우팅 이벤트
    document.addEventListener('yt-navigate-start', () => {
      // 페이지 이동 시작 시 이전 페이지 오버레이 정리
      removeAllOverlays();
    });

    document.addEventListener('yt-navigate-finish', () => {
      // 페이지 이동 완료 후 새 페이지 처리
      setTimeout(() => {
        onRouteChange();
      }, 100); // 짧은 지연으로 DOM 안정화 대기
    });

    document.addEventListener('yt-page-data-updated', () => {
      // 페이지 데이터 업데이트 시에도 처리
      setTimeout(() => {
        onRouteChange();
      }, 100);
    });

    // 혹시 모를 pushState 사용 케이스에 대비(보통 위 이벤트로 충분)
    const _pushState = history.pushState;
    history.pushState = function(...args) {
      _pushState.apply(this, args);
      queueMicrotask(() => {
        setTimeout(onRouteChange, 100);
      });
    };
    const _replaceState = history.replaceState;
    history.replaceState = function(...args) {
      _replaceState.apply(this, args);
      queueMicrotask(() => {
        setTimeout(onRouteChange, 100);
      });
    };

    window.addEventListener('popstate', () => {
      setTimeout(onRouteChange, 100);
    });

  }

  // 초기화
  function init() {
    
    // 페이지 로드 완료 대기
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        setTimeout(init, 1000);
      });
      return;
    }

    // 네비게이션 감지 설정 (라우팅 처리 포함)
    setupNavigationListener();
  }

  // 스크립트 시작
  init();

})();
