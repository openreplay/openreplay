import { describeToolInput } from '../utils/describeToolInput';

interface LoadingViewProps {
  tool?: string;
  args?: Record<string, unknown>;
}

// Shown from the moment the model starts a call, so the user reads what is
// being fetched instead of a blank widget.
function LoadingView({ tool, args }: LoadingViewProps) {
  const { title, details } = describeToolInput(tool, args);
  return (
    <div className="view-loading">
      <div className="replay-spinner" />
      <div className="view-loading-title">{title}…</div>
      {details.length > 0 && (
        <div className="view-loading-details">
          {details.map((detail, i) => (
            <span key={i} className="view-loading-chip">{detail}</span>
          ))}
        </div>
      )}
    </div>
  );
}

export default LoadingView;
