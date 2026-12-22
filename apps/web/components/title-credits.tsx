import type { JSX } from "react";
import type { TitleCredits } from "../lib/title-hub";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { PosterImage } from "./poster-image";

function personInitial(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed.slice(0, 1).toUpperCase() : "?";
}

/**
 * 详情页演职员信息区（方案 A：主创紧凑文本行 + 主演头像横滑卡片）。
 * 适用于电影与剧集/动漫/综艺详情页，无数据时自动隐藏。
 */
export function TitleCreditsSection({
  credits,
}: {
  credits: TitleCredits | undefined;
}): JSX.Element | null {
  if (!credits) return null;
  const { directors, creators, writers, cast } = credits;
  const crewRows: Array<{ label: string; names: string }> = [];

  if (directors.length > 0) {
    crewRows.push({
      label: "导演",
      names: directors.map((p) => p.name).join(" / "),
    });
  }
  if (creators.length > 0) {
    crewRows.push({
      label: "主创",
      names: creators.map((p) => p.name).join(" / "),
    });
  }
  if (writers.length > 0) {
    crewRows.push({
      label: "编剧",
      names: writers.map((p) => p.name).join(" / "),
    });
  }

  if (crewRows.length === 0 && cast.length === 0) return null;

  return (
    <section className="title-credits" aria-label="演职员表">
      {crewRows.length > 0 ? (
        <dl className="title-crew-list">
          {crewRows.map((row) => (
            <div className="title-crew-row" key={row.label}>
              <dt className="title-crew-label">{row.label}</dt>
              <dd className="title-crew-names">{row.names}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {cast.length > 0 ? (
        <div className="title-cast-block">
          <h2 className="movie-synopsis-label title-cast-heading">主演</h2>
          <div className="title-cast-track" role="list" aria-label="主演列表">
            {cast.map((actor) => {
              const avatarSrc = tmdbImageUrl(actor.profilePath, "w342");
              return (
                <div
                  className="title-cast-card"
                  role="listitem"
                  key={`actor-${actor.id}`}
                  title={actor.role ? `${actor.name} · 饰 ${actor.role}` : actor.name}
                >
                  <div className="title-cast-avatar">
                    {avatarSrc ? (
                      <PosterImage
                        src={avatarSrc}
                        alt={actor.name}
                        loading="lazy"
                        fallback={
                          <span className="title-cast-fallback" aria-hidden>
                            {personInitial(actor.name)}
                          </span>
                        }
                      />
                    ) : (
                      <span className="title-cast-fallback" aria-hidden>
                        {personInitial(actor.name)}
                      </span>
                    )}
                  </div>
                  <span className="title-cast-name">{actor.name}</span>
                  {actor.role ? <span className="title-cast-role">{actor.role}</span> : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}
