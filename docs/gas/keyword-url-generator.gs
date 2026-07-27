/**
 * IG キーワード施策 — 友だち追加 URL 発行スクリプト
 *
 * メニューから utm_content を入力すると、
 * LINE 友だち追加 URL を生成してコピー可能なモーダルで表示する。
 */

const BASE_URL = 'https://mk.magical-pass.com/auth/line';
const REF_CODE = 'ig_keyword';
const UTM_SOURCE = 'instagram';
const UTM_MEDIUM = 'dm';

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('🔗 友だち追加URL')
    .addItem('URL を発行', 'showDialog')
    .addToUi();
}

function showDialog() {
  const html = HtmlService.createHtmlOutput(`
    <style>
      * { box-sizing: border-box; margin: 0; padding: 0; }
      body { font-family: 'Google Sans', sans-serif; padding: 20px; }
      label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; color: #333; }
      input {
        width: 100%; padding: 10px 12px; font-size: 14px;
        border: 1.5px solid #ddd; border-radius: 6px; outline: none;
      }
      input:focus { border-color: #06C755; }
      .hint { font-size: 11px; color: #999; margin-top: 4px; }
      .error {
        font-size: 12px; color: #d93025; margin-top: 6px;
        display: none;
      }
      .btn {
        margin-top: 16px; width: 100%; padding: 10px;
        border: none; border-radius: 6px;
        font-size: 14px; font-weight: 600; cursor: pointer;
      }
      .btn-primary { background: #06C755; color: #fff; }
      .btn-primary:hover { opacity: 0.9; }
      .btn-primary:disabled { background: #ccc; cursor: default; }

      /* 結果画面 */
      #result { display: none; }
      .url-label { font-size: 12px; color: #666; margin-bottom: 6px; }
      .url-box {
        width: 100%; padding: 10px 12px; font-size: 12px;
        background: #f5f5f5; border: 1.5px solid #ddd; border-radius: 6px;
        word-break: break-all; line-height: 1.5;
        user-select: all; cursor: text;
      }
      .copied {
        text-align: center; font-size: 13px; color: #06C755;
        font-weight: 600; margin-top: 8px; display: none;
      }
      .spinner {
        display: none; text-align: center; margin-top: 16px;
        font-size: 13px; color: #999;
      }
      .another {
        margin-top: 8px; width: 100%; padding: 8px;
        background: #fff; color: #06C755; border: 1.5px solid #06C755;
        border-radius: 6px; font-size: 13px; font-weight: 600; cursor: pointer;
      }
      .another:hover { background: #f0faf5; }
    </style>

    <!-- 入力画面 -->
    <div id="input">
      <label>utm_content（英数字・スネークケース）</label>
      <input type="text" id="utmContent" placeholder="touka" autofocus
             onkeydown="if(event.key==='Enter') generate()" />
      <div class="hint">例: DMキーワードが「農大稲花小学校」なら「touka」と入力</div>
      <div class="error" id="inputError"></div>
      <button class="btn btn-primary" id="genBtn" onclick="generate()">URL を生成</button>
      <div class="spinner" id="spinner">生成中...</div>
    </div>

    <!-- 結果画面 -->
    <div id="result">
      <div class="url-label">生成された URL</div>
      <div class="url-box" id="url"></div>
      <button class="btn btn-primary" onclick="copyUrl()">コピー</button>
      <div class="copied" id="copied">✓ コピーしました</div>
      <div class="error" id="copyError">自動コピーできませんでした。上の URL を選択して手動でコピーしてください</div>
      <button class="another" onclick="reset()">別のキーワードで生成</button>
    </div>

    <script>
      var BASE = '${BASE_URL}';
      var PARAMS = 'ref=${REF_CODE}&utm_source=${UTM_SOURCE}&utm_medium=${UTM_MEDIUM}';

      function generate() {
        var val = document.getElementById('utmContent').value.trim().toLowerCase().replace(/\\s+/g, '_');
        var inputError = document.getElementById('inputError');
        if (!val) {
          inputError.textContent = 'キーワードを入力してください';
          inputError.style.display = 'block';
          return;
        }
        if (!/^[a-z0-9_]+$/.test(val) || val.length > 50) {
          inputError.textContent = '英数字とアンダースコアのみ・50文字以内で入力してください';
          inputError.style.display = 'block';
          return;
        }
        inputError.style.display = 'none';

        document.getElementById('genBtn').disabled = true;
        document.getElementById('spinner').style.display = 'block';

        var url = BASE + '?' + PARAMS + '&utm_content=' + encodeURIComponent(val);

        // 少し待ってから表示（体感のため）
        setTimeout(function() {
          document.getElementById('url').textContent = url;
          document.getElementById('input').style.display = 'none';
          document.getElementById('result').style.display = 'block';
        }, 200);
      }

      function copyUrl() {
        var text = document.getElementById('url').textContent;
        var showCopyError = function() {
          document.getElementById('copyError').style.display = 'block';
        };
        // Apps ScriptのHTMLはsandbox付きiframeで動くため、Clipboard APIが
        // 使えない環境では手動コピーへ誘導する（url-boxはuser-select:all）
        if (!navigator.clipboard || !navigator.clipboard.writeText) {
          showCopyError();
          return;
        }
        navigator.clipboard.writeText(text).then(function() {
          document.getElementById('copyError').style.display = 'none';
          document.getElementById('copied').style.display = 'block';
          setTimeout(function() {
            document.getElementById('copied').style.display = 'none';
          }, 1500);
        }, showCopyError);
      }

      function reset() {
        document.getElementById('input').style.display = 'block';
        document.getElementById('result').style.display = 'none';
        document.getElementById('genBtn').disabled = false;
        document.getElementById('spinner').style.display = 'none';
        document.getElementById('inputError').style.display = 'none';
        document.getElementById('copyError').style.display = 'none';
        document.getElementById('utmContent').value = '';
        document.getElementById('utmContent').focus();
      }
    </script>
  `)
    .setWidth(400)
    .setHeight(280);

  SpreadsheetApp.getUi().showModalDialog(html, '友だち追加 URL 発行');
}
