import { useState, useCallback, useEffect, useRef } from 'react';
import { getSettings } from '../utils/settings.js';

function formatTime(seconds) {
  if (!isFinite(seconds) || seconds < 0) return '0:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export default function MovieLibraryPanel({
  emit,
  movies = [],
  onReorderMovies,
  playbackState = null,
  open,
  onOpenChange,
}) {
  const [dragIndex, setDragIndex] = useState(null);
  const [dragOverIndex, setDragOverIndex] = useState(null);
  const [currentDir, setCurrentDir] = useState('');
  const [folders, setFolders] = useState([]);
  const [browsedMovies, setBrowsedMovies] = useState(null);
  const [loading, setLoading] = useState(false);
  const dirRef = useRef('');
  dirRef.current = currentDir;

  const loadDir = useCallback(async (dir) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/movies/browse?dir=${encodeURIComponent(dir)}`);
      const data = await res.json();
      if (dirRef.current !== dir) return;
      setFolders(Array.isArray(data.folders) ? data.folders : []);
      setBrowsedMovies(Array.isArray(data.movies) ? data.movies : []);
    } catch {
      if (dirRef.current === dir) {
        setFolders([]);
        setBrowsedMovies([]);
      }
    } finally {
      if (dirRef.current === dir) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) loadDir(currentDir);
  }, [open, currentDir, loadDir]);

  const handleRefreshMovies = useCallback(() => {
    loadDir(currentDir);
    emit('host:refreshMovies', {}, (res) => {
      if (res?.error) console.error(res.error);
    });
  }, [emit, currentDir, loadDir]);

  const handleDragStart = useCallback((index) => (e) => {
    setDragIndex(index);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(index));
  }, []);

  const handleDragOver = useCallback((index) => (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDragOverIndex(index);
  }, []);

  const handleDrop = useCallback((index) => (e) => {
    e.preventDefault();
    const from = dragIndex ?? parseInt(e.dataTransfer.getData('text/plain'), 10);
    setDragIndex(null);
    setDragOverIndex(null);
    if (Number.isNaN(from) || from === index) return;
    const next = [...movies];
    const [moved] = next.splice(from, 1);
    next.splice(index, 0, moved);
    onReorderMovies?.(next);
  }, [dragIndex, movies, onReorderMovies]);

  const handleDragEnd = useCallback(() => {
    setDragIndex(null);
    setDragOverIndex(null);
  }, []);

  const handlePlayMovie = (movieName) => {
    onOpenChange(false);
    emit('host:playMovie', { movie: movieName, quality: getSettings().defaultQuality }, (response) => {
      if (response?.error) alert(response.error);
    });
  };

  const segments = currentDir ? currentDir.split('/') : [];
  const shownMovies = currentDir === '' && browsedMovies === null ? movies : (browsedMovies || []);
  const atRoot = currentDir === '';

  return (
    <>
      <div className={`movie-panel-tab${open ? ' open' : ''}`} onClick={() => onOpenChange(!open)}>
        🎬
      </div>

      <div className={`movie-panel${open ? ' open' : ''}`}>
        <div className="movie-panel-header">
          <h4>{atRoot ? 'Select Movie' : segments[segments.length - 1]}</h4>
          <div className="movie-panel-actions">
            {!atRoot && (
              <button className="movie-panel-refresh" onClick={() => setCurrentDir(segments.slice(0, -1).join('/'))} title="Up one folder">⬆</button>
            )}
            <button className="movie-panel-refresh" onClick={handleRefreshMovies} title="Refresh movie list">🔄</button>
            <button className="movie-panel-close" onClick={() => onOpenChange(false)}>✕</button>
          </div>
        </div>

        {!atRoot && (
          <div className="movie-breadcrumbs">
            <button className="movie-crumb" onClick={() => setCurrentDir('')}>Movies</button>
            {segments.map((segment, index) => (
              <span key={index}>
                <span className="movie-crumb-sep">›</span>
                <button className="movie-crumb" onClick={() => setCurrentDir(segments.slice(0, index + 1).join('/'))}>
                  {segment}
                </button>
              </span>
            ))}
          </div>
        )}

        <div className="movie-panel-list">
          {loading && <p>Loading…</p>}
          {!loading && folders.length === 0 && shownMovies.length === 0 && <p>No movies found in folder.</p>}

          {!loading && folders.map((folder) => (
            <button
              key={folder.path}
              className="movie-item movie-folder"
              onClick={() => setCurrentDir(folder.path)}
              title={`Open ${folder.displayName}`}
            >
              <span className="movie-folder-icon">📁</span>
              <span>{folder.displayName}</span>
              <span className="movie-count">{folder.count} video{folder.count === 1 ? '' : 's'}</span>
            </button>
          ))}

          {!loading && shownMovies.map((movie, index) => (
            <button
              key={movie.name}
              className={`movie-item ${playbackState?.movie === movie.name ? 'active' : ''} ${dragIndex === index ? 'dragging' : ''} ${dragOverIndex === index ? 'drag-over' : ''}`}
              onClick={() => handlePlayMovie(movie.name)}
              draggable={atRoot}
              onDragStart={atRoot ? handleDragStart(index) : undefined}
              onDragOver={atRoot ? handleDragOver(index) : undefined}
              onDrop={atRoot ? handleDrop(index) : undefined}
              onDragEnd={atRoot ? handleDragEnd : undefined}
            >
              {atRoot && <span className="movie-drag-handle" title="Drag to reorder">⋮⋮</span>}
              <span>
                {movie.displayName}
                {movie.cached && <span className="movie-cached" title="Cached"></span>}
              </span>
              {movie.duration && <span className="duration">{formatTime(movie.duration)}</span>}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}
