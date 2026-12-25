import { api } from '../api.js';
import PdfViewer from './PdfViewer.jsx';

// What a file that isn't text looks like when it is selected: the figure
// itself, the PDF, or a way to download it. These used to open in the text
// editor, where the first keystroke saved them back as garbage.
export default function FilePreview({ projectId, path }) {
  const url = api.rawUrl(projectId, path);
  const name = path.split('/').pop();
  if (/\.pdf$/i.test(path)) {
    return <PdfViewer url={url} projectId={projectId} />;
  }
  if (/\.(png|jpe?g|gif|webp)$/i.test(path)) {
    return (
      <div className="file-preview">
        <img src={url} alt={name} />
        <p>
          {path} · <a href={url} download={name}>Download</a>
        </p>
      </div>
    );
  }
  return (
    <div className="empty-state">
      <p>{name} can't be shown or edited here.</p>
      <p>
        <a href={url} download={name}>
          Download it
        </a>{' '}
        to open it on your computer.
      </p>
    </div>
  );
}
