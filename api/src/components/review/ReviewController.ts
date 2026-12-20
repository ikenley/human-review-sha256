import { type Request, type Response, Router } from "express";
import type AuthenticationMiddlewareProvider from "../../auth/AuthenticationMiddlewareProvider.ts";
import type AuthorizationMiddleware from "../../auth/AuthorizationMiddleware.ts";
import type { ApiCradle } from "../../container/Cradle.ts";
import { getRequestScope } from "../../container/getRequestScope.ts";

const route = Router();

/** /api/review routes. */
export default class ReviewController {
  protected authenticationMiddlewareProvider: AuthenticationMiddlewareProvider;
  protected authorizationMiddleware: AuthorizationMiddleware;

  constructor({
    authenticationMiddlewareProvider,
    authorizationMiddleware,
  }: ApiCradle) {
    this.authenticationMiddlewareProvider = authenticationMiddlewareProvider;
    this.authorizationMiddleware = authorizationMiddleware;
  }

  public registerRoutes(app: Router) {
    app.use("/review", route);

    route.use(this.authenticationMiddlewareProvider.provide());

    route.post(
      "/",
      this.authorizationMiddleware.requireMachine,
      async (req: Request, res: Response) => {
        const { reviewService, principal } = getRequestScope(res).cradle;
        const result = await reviewService.create(req.body, principal);
        res.status(result.created ? 201 : 200).json(result.body);
      },
    );

    route.post(
      "/:reviewId/confirm",
      this.authorizationMiddleware.requireHuman,
      async (req: Request<{ reviewId: string }>, res: Response) => {
        const { reviewService, principal } = getRequestScope(res).cradle;
        res.json(
          await reviewService.confirm(req.params.reviewId, req.body, principal),
        );
      },
    );

    route.post(
      "/:reviewId/cancel",
      this.authorizationMiddleware.requireMachine,
      async (req: Request<{ reviewId: string }>, res: Response) => {
        const { reviewService, principal } = getRequestScope(res).cradle;
        res.json(
          await reviewService.cancel(req.params.reviewId, req.body, principal),
        );
      },
    );

    route.get(
      "/:reviewId",
      this.authorizationMiddleware.requireAny,
      async (req: Request<{ reviewId: string }>, res: Response) => {
        const { reviewService } = getRequestScope(res).cradle;
        res.json(await reviewService.get(req.params.reviewId));
      },
    );
  }
}
