import Link from "next/link";
import styles from "./page.module.css";

export default function Privacy() {
  return (
    <main className={styles.main}>
      <p>
        このアプリは
        <a href="https://openai.com/ja-JP/index/introducing-gpt-live-1-2/" target="_blank" rel="noopener noreferrer">
          GPT-Live-1.2 API
        </a>
        を利用した音声チャットのデモです。
        <br />
        このアプリは録音・録画や会話履歴の保存を行いません。送信後のデータには
        <a href="https://developers.openai.com/api/docs/guides/your-data" target="_blank" rel="noopener noreferrer">
          OpenAI のデータ保持ポリシー
        </a>
        が適用され、学習データとしては利用されません。
      </p>
      <p>
        通話は音声のみで始まります。カメラをオンにすると、右下に表示される映像をOpenAIに送信します。マイクをミュートしても映像の共有は続きます。
        「共有を停止」を押すとカメラが停止します。送信済みの映像は、その後の会話でも参照されることがあります。
      </p>
      <p>
        映像の共有には追加料金がかかります。発話待ちやミュート中も接続と課金は続きます。会話が60秒間途切れたとき、または接続から10分経ったときに、ブラウザが終了を要求します。回答の生成中や音声の再生中は無言時間に含めません。
      </p>
      <Link href="/">← Back</Link>
    </main>
  );
}
