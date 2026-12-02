function IdleView({ signedIn }: { signedIn?: boolean }) {
  return (
    <div className="view-empty" style={{ padding: '40px' }}>
      <div className="view-empty-title">{signedIn ? 'Signed in' : 'Waiting for data...'}</div>
      <div className="view-empty-text">
        {signedIn
          ? 'Ask the assistant to run the request again.'
          : 'Sessions, charts and replays show up here when the assistant fetches them.'}
      </div>
    </div>
  );
}

export default IdleView;
